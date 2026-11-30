/**
 * Đánh giá độ chính xác CHỌN CÔNG CỤ (tool-selection accuracy) của trợ lý AI.
 *
 * - Mỗi câu hỏi được gửi cho LLM đúng 1 lượt, với cùng system prompt và danh sách
 *   công cụ mà AiAgentService dùng cho khách ĐÃ ĐĂNG NHẬP.
 * - Chỉ ghi lại công cụ mà LLM CHỌN; KHÔNG thực thi công cụ nào (không đụng DB,
 *   không tạo đơn). Vì vậy script không cần PostgreSQL/Redis/Pinecone.
 * - Một câu được tính ĐÚNG khi:
 *     + nhãn có 'none' và LLM không gọi công cụ nào, hoặc
 *     + LLM gọi ít nhất một công cụ nằm trong nhãn.
 *
 * Chạy:  npm run eval:tools -- --runs=3
 * - Kết quả từng câu được ghi NGAY vào tool-eval-run-<n>.jsonl, nên nếu dừng giữa chừng
 *   (hết hạn mức ngày, mất mạng, Ctrl+C) thì lần chạy sau tự làm tiếp từ câu chưa xong.
 * - Khi hết hạn mức NGÀY của Gemini, script tự dừng và báo; chạy lại lệnh vào hôm sau.
 * - Khi đủ cả N lượt, script tổng hợp vào tool-eval-result.json.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { GeminiProvider } from '../../llm/gemini.provider';
import { LlmMessage } from '../../llm/llm-provider.interface';
import { AI_AGENT_TOOLS } from '../../tools/ai-agent-tools.definitions';
import { buildSystemPrompt } from '../../constants/system-prompt.constant';

const DATA_FILE = path.join(__dirname, 'tool-eval-set.csv');
const RESULT_FILE = path.join(__dirname, 'tool-eval-result.json');
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 4000); // giãn cách để không vượt hạn mức
const RUNS = Number(
  process.argv.find((a) => a.startsWith('--runs='))?.split('=')[1] ?? 1,
);
// Địa chỉ khách sạn đưa vào system prompt, để giống môi trường thật.
const HOTEL_ADDRESS = process.env.EVAL_HOTEL_ADDRESS;

interface Row {
  id: string;
  scenario: string;
  split: 'dev' | 'test';
  category: string;
  expected: string[];
  query: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Đọc CSV (có hỗ trợ ô chứa dấu phẩy/ngoặc kép) ─────────────────────────
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function loadRows(): Row[] {
  const [header, ...body] = parseCsv(fs.readFileSync(DATA_FILE, 'utf8').replace(/^﻿/, ''));
  const col = (name: string) => header.indexOf(name);
  return body.map((c) => ({
    id: c[col('id')],
    scenario: c[col('scenario')],
    split: c[col('split')] as 'dev' | 'test',
    category: c[col('category')],
    expected: c[col('expected')].split('|').map((s) => s.trim()),
    query: c[col('query')],
  }));
}

// ── Gọi LLM 1 lượt, thử lại khi lỗi tạm thời ───────────────────────────────
async function firstTurn(
  llm: GeminiProvider,
  query: string,
): Promise<{ tools: string[]; text: string }> {
  const messages: LlmMessage[] = [
    {
      role: 'system',
      parts: [{
        type: 'text',
        text: buildSystemPrompt({
          isGuest: false,
          hotelLocation: HOTEL_ADDRESS
            ? { configured: true, address: HOTEL_ADDRESS }
            : { configured: false },
        }),
      }],
    },
    { role: 'user', parts: [{ type: 'text', text: query }] },
  ];
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await llm.chat(messages, AI_AGENT_TOOLS);
      return {
        tools: [...new Set(res.toolCalls.map((t) => t.name))],
        // Lưu câu trả lời khi KHÔNG gọi công cụ, để phân biệt "hỏi lại thông tin"
        // với "tự trả lời bằng kiến thức của mô hình".
        text: (res.text ?? '').slice(0, 400),
      };
    } catch (err) {
      if (isDailyQuota(err)) throw new DailyQuotaError(String((err as Error).message));
      if (attempt >= 5) throw err;
      const wait = 5000 * attempt;
      console.warn(`  lỗi (${(err as Error).message}), thử lại sau ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

class DailyQuotaError extends Error {}

// Lỗi hết hạn mức THEO NGÀY: thử lại vô ích, phải dừng và chạy tiếp hôm sau.
function isDailyQuota(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return msg.includes('429') && /PerDay|per day/i.test(msg);
}

const runFile = (run: number) => path.join(__dirname, `tool-eval-run-${run}.jsonl`);

interface Done { id: string; called: string[]; reply: string; ok: boolean }

function loadDone(run: number): Map<string, Done> {
  const done = new Map<string, Done>();
  if (!fs.existsSync(runFile(run))) return done;
  for (const line of fs.readFileSync(runFile(run), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const d = JSON.parse(line) as Done;
    done.set(d.id, d);
  }
  return done;
}

const isCorrect = (expected: string[], called: string[]) =>
  called.length === 0
    ? expected.includes('none')
    : called.some((t) => expected.includes(t));

function summarize(results: { row: Row; called: string[]; ok: boolean }[]) {
  const acc = (xs: typeof results) =>
    xs.length ? +((100 * xs.filter((x) => x.ok).length) / xs.length).toFixed(1) : null;
  const byCategory: Record<string, { n: number; acc: number | null }> = {};
  for (const cat of [...new Set(results.map((r) => r.row.category))]) {
    const xs = results.filter((r) => r.row.category === cat);
    byCategory[cat] = { n: xs.length, acc: acc(xs) };
  }
  // Ma trận nhầm lẫn: nhãn chính (công cụ đầu tiên trong nhãn) × công cụ LLM gọi đầu tiên
  const confusion: Record<string, Record<string, number>> = {};
  for (const r of results) {
    const gold = r.row.expected[0];
    const pred = r.called[0] ?? 'none';
    confusion[gold] ??= {};
    confusion[gold][pred] = (confusion[gold][pred] ?? 0) + 1;
  }
  return { n: results.length, accuracy: acc(results), byCategory, confusion };
}

async function main() {
  const llm = new GeminiProvider(new ConfigService());
  const rows = loadRows();
  console.log(`Đọc ${rows.length} câu, chạy ${RUNS} lần.`);

  const runs: { run: number; dev: unknown; test: unknown; test_survey: unknown; test_team: unknown; all: unknown; details: unknown[] }[] = [];
  for (let run = 1; run <= RUNS; run++) {
    const done = loadDone(run);
    const todo = rows.filter((r) => !done.has(r.id));
    if (todo.length) console.log(`Lượt ${run}: đã có ${done.size}/${rows.length} câu, còn ${todo.length} câu.`);
    for (const row of todo) {
      let called: string[];
      let reply: string;
      try {
        ({ tools: called, text: reply } = await firstTurn(llm, row.query));
      } catch (err) {
        if (err instanceof DailyQuotaError) {
          console.log(
            `\nĐÃ HẾT HẠN MỨC NGÀY của Gemini. Tiến độ đã được lưu (lượt ${run}: ${done.size}/${rows.length} câu).` +
              `\nChạy lại đúng lệnh này sau khi hạn mức được cấp lại; script sẽ làm tiếp từ câu chưa xong.`,
          );
          process.exit(0);
        }
        throw err;
      }
      const ok = isCorrect(row.expected, called);
      const d: Done = { id: row.id, called, reply: called.length ? '' : reply, ok };
      fs.appendFileSync(runFile(run), JSON.stringify(d) + '\n');
      done.set(row.id, d);
      console.log(`[run ${run}] ${done.size}/${rows.length} ${ok ? 'OK ' : 'SAI'} ${row.id} -> ${called.join(',') || 'none'}`);
      await sleep(DELAY_MS);
    }

    const results = rows.map((row) => {
      const d = done.get(row.id)!;
      return { row, called: d.called, reply: d.reply, ok: d.ok };
    });
    const isTeam = (r: { row: Row }) => r.row.id.startsWith('T-'); // câu nhóm bổ sung
    const test = results.filter((r) => r.row.split === 'test');
    runs.push({
      run,
      dev: summarize(results.filter((r) => r.row.split === 'dev')),
      test: summarize(test),
      test_survey: summarize(test.filter((r) => !isTeam(r))),
      test_team: summarize(test.filter(isTeam)),
      all: summarize(results),
      details: results.map((r) => ({
        id: r.row.id, source: r.row.id.startsWith('T-') ? 'team' : 'survey',
        split: r.row.split, category: r.row.category,
        expected: r.row.expected.join('|'), called: r.called.join('|') || 'none',
        ok: r.ok, query: r.row.query, reply: r.reply,
      })),
    });
  }

  // Trung bình và độ lệch chuẩn accuracy qua các lần chạy
  const stat = (key: 'dev' | 'test' | 'test_survey' | 'test_team' | 'all') => {
    const xs = runs.map((r) => (r[key] as { accuracy: number }).accuracy);
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
    return { mean: +mean.toFixed(1), sd: +sd.toFixed(1), perRun: xs };
  };
  const output = {
    model: process.env.GEMINI_MODEL ?? '(mặc định trong GeminiProvider)',
    date: new Date().toISOString(),
    runs: RUNS,
    accuracy: {
      dev: stat('dev'),
      test: stat('test'),
      test_survey: stat('test_survey'),
      test_team: stat('test_team'),
      all: stat('all'),
    },
    perRun: runs,
  };
  fs.writeFileSync(RESULT_FILE, JSON.stringify(output, null, 2));
  console.log('\nAccuracy (test):', output.accuracy.test);
  console.log('Đã ghi', RESULT_FILE);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});