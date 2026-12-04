/**
 * Đánh giá CÂU TRẢ LỜI CUỐI của trợ lý cho câu hỏi chính sách (RAG end-to-end).
 * Tiêu chí chấm: tieu-chi-cham-RAG.md (cùng thư mục).
 *
 * - Dùng tập TEST của faq-eval-set.ts (phần tử ở vị trí lẻ, cùng quy tắc chia với
 *   evaluate-rag.ts).
 * - Mỗi câu chạy như hệ thống thật: system prompt + 11 công cụ, tối đa 6 vòng. Riêng
 *   get_policy được THỰC THI THẬT qua FaqEmbeddingService (Pinecone + PostgreSQL); các
 *   công cụ khác trả lỗi "không khả dụng" và được ghi lại.
 *
 * Chạy:
 *   npm run eval:answers -- --runs=3   sinh câu trả lời, ghi answer-eval-run-<n>.jsonl
 *                                      (dừng giữa chừng thì chạy lại để làm tiếp)
 *   npm run eval:answers -- --export   gộp 3 lượt, xáo trộn, xuất file chấm:
 *                                      cham-nguoi-1.csv, cham-nguoi-2.csv (cho 2 người chấm)
 *                                      cham-key.csv (đối chiếu mã -> lượt/câu; người chấm KHÔNG mở)
 *                                      Từ chối ghi đè nếu đã có cham-key.csv (thêm --force để ép).
 *   npm run eval:answers -- --export-new  chỉ xuất các câu trả lời CHƯA có trong cham-key.csv
 *                                      (khi bổ sung câu vào tập test) ra cham-nguoi-1-bo-sung.csv,
 *                                      cham-nguoi-2-bo-sung.csv, cham-key-bo-sung.csv; mã nối tiếp.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Faq } from '../../entities/faq.entity';
import { FaqEmbeddingService } from '../faq-embedding.service';
import { GeminiProvider } from '../../llm/gemini.provider';
import { LlmChatResult, LlmMessage } from '../../llm/llm-provider.interface';
import { AI_AGENT_TOOLS } from '../../tools/ai-agent-tools.definitions';
import { buildSystemPrompt } from '../../constants/system-prompt.constant';
import { EVAL_SET } from './faq-eval-set';

const DIR = __dirname;
const MAX_TOOL_ROUNDS = 6; // giống AiAgentService
// Mỗi câu gọi chat ~2 lần (tra cứu + trả lời) nên giãn cách gấp đôi eval:tools.
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 8000);
const RUNS = Number(
  process.argv.find((a) => a.startsWith('--runs='))?.split('=')[1] ?? 3,
);
const EXPORT_NEW = process.argv.includes('--export-new');
const EXPORT = process.argv.includes('--export') || EXPORT_NEW;
const HOTEL_ADDRESS = process.env.EVAL_HOTEL_ADDRESS;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runFile = (run: number) => path.join(DIR, `answer-eval-run-${run}.jsonl`);

// Tập test: vị trí lẻ trong EVAL_SET (evaluate-rag.ts: i % 2 === 0 là dev).
const TEST_ITEMS = EVAL_SET.map((item, i) => ({ id: `Q${i}`, ...item })).filter(
  (_, i) => i % 2 === 1,
);

interface Retrieved {
  question: string;
  answer: string;
  similarity: number;
  lowConfidence: boolean;
}

interface AnswerRecord {
  id: string;
  query: string;
  expectedQuestion: string | null;
  goldAnswer: string | null;
  toolsCalled: string[];
  policyQueries: string[]; // tham số query mà LLM điền khi gọi get_policy
  retrieved: Retrieved[];
  reply: string;
  rounds: number;
  maxRoundsHit: boolean;
}

class DailyQuotaError extends Error {}

function isDailyQuota(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return msg.includes('429') && /PerDay|per day/i.test(msg);
}

async function chatWithRetry(
  llm: GeminiProvider,
  messages: LlmMessage[],
): Promise<LlmChatResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await llm.chat(messages, AI_AGENT_TOOLS);
    } catch (err) {
      if (isDailyQuota(err)) throw new DailyQuotaError(String((err as Error).message));
      if (attempt >= 5) throw err;
      const wait = 5000 * attempt;
      console.warn(`  lỗi (${(err as Error).message}), thử lại sau ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

// search() nuốt lỗi (embed bị 429, Pinecone lỗi) và trả []. Kho có 91 FAQ nên Pinecone
// luôn trả đủ top-k; rỗng = lỗi hạ tầng -> thử lại, vẫn rỗng thì dừng script (tiến độ đã
// lưu) thay vì để LLM trả lời không có ngữ cảnh rồi bị chấm sai oan.
async function searchOrFail(faqService: FaqEmbeddingService, q: string) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const hits = await faqService.search(q);
    if (hits.length) return hits;
    console.warn(`  get_policy rỗng cho "${q}" (lần ${attempt}), thử lại sau ${15 * attempt}s`);
    await sleep(15_000 * attempt);
  }
  throw new Error(
    `get_policy vẫn rỗng cho "${q}" sau 4 lần: có thể hết hạn mức embedding hoặc Pinecone lỗi. ` +
      'Kiểm tra rồi chạy lại lệnh, script sẽ làm tiếp từ câu chưa xong.',
  );
}

// ── Chạy 1 câu hỏi qua vòng lặp Function Calling ─────────────────────────
async function answerOne(
  llm: GeminiProvider,
  faqService: FaqEmbeddingService,
  query: string,
): Promise<Omit<AnswerRecord, 'id' | 'query' | 'expectedQuestion' | 'goldAnswer'>> {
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
  const toolsCalled: string[] = [];
  const policyQueries: string[] = [];
  const retrieved: Retrieved[] = [];

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    const res = await chatWithRetry(llm, messages);
    if (res.toolCalls.length === 0) {
      return { toolsCalled, policyQueries, retrieved, reply: res.text ?? '', rounds: round, maxRoundsHit: false };
    }

    messages.push({
      role: 'model',
      parts: [
        ...(res.text ? [{ type: 'text' as const, text: res.text }] : []),
        ...res.toolCalls.map((c) => ({
          type: 'tool_call' as const,
          id: c.id,
          name: c.name,
          args: c.args,
          thoughtSignature: c.thoughtSignature,
        })),
      ],
    });

    const resultParts: LlmMessage['parts'] = [];
    for (const call of res.toolCalls) {
      toolsCalled.push(call.name);
      let result: unknown;
      if (call.name === 'get_policy') {
        const q = typeof call.args.query === 'string' ? call.args.query.trim() : '';
        policyQueries.push(q);
        if (!q) {
          result = { success: false, error: 'Thiếu nội dung câu hỏi cần tra cứu chính sách.' };
        } else {
          const hits = await searchOrFail(faqService, q);
          for (const h of hits) {
            retrieved.push({
              question: h.entry.question,
              answer: h.entry.answer,
              similarity: h.similarity,
              lowConfidence: h.lowConfidence,
            });
          }
          // Giữ đúng định dạng kết quả của AiAgentToolsService.getPolicy()
          result = {
            success: true,
            data: {
              query: q,
              results: hits.map((h) => ({
                question: h.entry.question,
                category: h.entry.category,
                content: h.entry.answer,
                similarity: h.similarity,
                lowConfidence: h.lowConfidence,
              })),
            },
          };
        }
      } else {
        result = { success: false, error: 'Công cụ này không khả dụng trong phép đo.' };
      }
      resultParts.push({ type: 'tool_result', id: call.id, name: call.name, result });
    }
    messages.push({ role: 'tool', parts: resultParts });
  }
  return { toolsCalled, policyQueries, retrieved, reply: '', rounds: MAX_TOOL_ROUNDS, maxRoundsHit: true };
}

function loadRun(run: number): Map<string, AnswerRecord> {
  const done = new Map<string, AnswerRecord>();
  if (!fs.existsSync(runFile(run))) return done;
  for (const line of fs.readFileSync(runFile(run), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as AnswerRecord;
    done.set(r.id, r);
  }
  return done;
}

// ── Sinh câu trả lời ──────────────────────────────────────────────────────
async function generate() {

  const ds = new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    entities: [Faq],
  });
  await ds.initialize();
  try {
    const faqRepo = ds.getRepository(Faq);
    const faqs = await faqRepo.find({ where: { isActive: true } });
    const goldByQuestion = new Map(faqs.map((f) => [f.question, f.answer]));
    const missing = TEST_ITEMS.filter((t) => t.expected && !goldByQuestion.has(t.expected));
    if (missing.length) {
      throw new Error(`expected không khớp FAQ nào:\n${missing.map((m) => ' - ' + m.expected).join('\n')}`);
    }

    const config = new ConfigService();
    const faqService = new FaqEmbeddingService(config, faqRepo);
    const llm = new GeminiProvider(config);
    console.log(`Tập test ${TEST_ITEMS.length} câu, chạy ${RUNS} lượt, model ${process.env.GEMINI_MODEL ?? '(mặc định)'}.`);

    for (let run = 1; run <= RUNS; run++) {
      const done = loadRun(run);
      for (const item of TEST_ITEMS.filter((t) => !done.has(t.id))) {
        let out: Awaited<ReturnType<typeof answerOne>>;
        try {
          out = await answerOne(llm, faqService, item.query);
        } catch (err) {
          if (err instanceof DailyQuotaError) {
            console.log(
              `\nĐÃ HẾT HẠN MỨC NGÀY của Gemini. Đã lưu tiến độ (lượt ${run}: ${done.size}/${TEST_ITEMS.length}).` +
                `\nChạy lại đúng lệnh này khi hạn mức được cấp lại.`,
            );
            return;
          }
          throw err;
        }
        const rec: AnswerRecord = {
          id: item.id,
          query: item.query,
          expectedQuestion: item.expected,
          goldAnswer: item.expected ? goldByQuestion.get(item.expected)! : null,
          ...out,
        };
        fs.appendFileSync(runFile(run), JSON.stringify(rec) + '\n');
        done.set(item.id, rec);
        console.log(`[run ${run}] ${done.size}/${TEST_ITEMS.length} ${item.id} -> ${out.toolsCalled.join(',') || 'none'}`);
        await sleep(DELAY_MS);
      }
    }
    console.log('\nXong. Xuất file chấm: --export (lần đầu) hoặc --export-new (chỉ câu mới, không ghi đè file đã chấm).');
  } finally {
    await ds.destroy();
  }
}

// ── Xuất file chấm ────────────────────────────────────────────────────────
// Xáo trộn có seed cố định để xuất lại vẫn ra cùng thứ tự (mã chấm không đổi).
function seededShuffle<T>(xs: T[], seed = 20260603): T[] {
  const a = [...xs];
  let s = seed;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const writeCsv = (file: string, rows: unknown[][]) =>
  // BOM để Excel đọc đúng tiếng Việt
  fs.writeFileSync(path.join(DIR, file), '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'));

function exportSheets() {
  const all: { run: number; rec: AnswerRecord }[] = [];
  for (let run = 1; run <= RUNS; run++) {
    const done = loadRun(run);
    if (done.size !== TEST_ITEMS.length) {
      throw new Error(`Lượt ${run} mới có ${done.size}/${TEST_ITEMS.length} câu. Chạy xong trước khi xuất.`);
    }
    for (const rec of done.values()) all.push({ run, rec });
  }

  // Bảo vệ file đã chấm: --export chỉ chạy lần đầu; về sau dùng --export-new.
  const keyFile = path.join(DIR, 'cham-key.csv');
  const graded = new Set<string>();
  let lastCode = 0;
  if (EXPORT_NEW) {
    const lines = fs.readFileSync(keyFile, 'utf8').replace(/^﻿/, '').split(/\r?\n/).slice(1).filter(Boolean);
    for (const line of lines) {
      // 3 cột đầu (mã, lượt, ID câu) không chứa dấu phẩy nên tách thẳng được.
      const [code, run, id] = line.split(',').map((c) => c.replace(/^"|"$/g, ''));
      graded.add(`${run}:${id}`);
      lastCode = Math.max(lastCode, Number(code.slice(1)));
    }
  } else if (fs.existsSync(keyFile) && !process.argv.includes('--force')) {
    throw new Error(
      'Đã có cham-key.csv: --export sẽ GHI ĐÈ file đã chấm. Dùng --export-new để chỉ xuất câu mới, ' +
        'hoặc thêm --force nếu chắc chắn muốn xuất lại từ đầu.',
    );
  }
  const pool = all.filter((x) => !graded.has(`${x.run}:${x.rec.id}`));
  if (pool.length === 0) {
    console.log('Không có câu trả lời mới cần chấm.');
    return;
  }
  const shuffled = seededShuffle(pool).map((x, i) => ({ code: `A${String(lastCode + i + 1).padStart(3, '0')}`, ...x }));
  const suffix = EXPORT_NEW ? '-bo-sung' : '';

  const header = ['Mã', 'Câu hỏi khách', 'Đáp án FAQ đúng', '2 FAQ đã truy xuất', 'Câu trả lời của trợ lý', 'Nhãn chính', 'Bịa (Có/Không)', 'Ghi chú'];
  const sheet = [
    header,
    ...shuffled.map(({ code, rec }) => {
      // Gộp FAQ trùng (LLM có thể gọi get_policy nhiều lần); ẩn điểm similarity.
      const faqs = [...new Map(rec.retrieved.map((r) => [r.question, r])).values()];
      return [
        code,
        rec.query,
        rec.goldAnswer ? `${rec.expectedQuestion}\n${rec.goldAnswer}` : 'KHÔNG CÓ',
        faqs.length ? faqs.map((f, i) => `[${i + 1}] ${f.question}\n${f.answer}`).join('\n\n') : '(không tra cứu)',
        rec.reply || '(trả lời rỗng)',
        '',
        '',
        '',
      ];
    }),
  ];
  writeCsv(`cham-nguoi-1${suffix}.csv`, sheet);
  writeCsv(`cham-nguoi-2${suffix}.csv`, sheet);
  writeCsv(`cham-key${suffix}.csv`, [
    ['Mã', 'Lượt', 'ID câu', 'Có đáp án', 'Công cụ đã gọi', 'Query LLM điền', 'Điểm top-1', 'lowConfidence', 'Số vòng', 'Hết vòng'],
    ...shuffled.map(({ code, run, rec }) => [
      code,
      run,
      rec.id,
      rec.expectedQuestion ? 'có' : 'không',
      rec.toolsCalled.join('|'),
      rec.policyQueries.join(' | '),
      rec.retrieved[0]?.similarity.toFixed(4) ?? '',
      rec.retrieved[0]?.lowConfidence ?? '',
      rec.rounds,
      rec.maxRoundsHit,
    ]),
  ]);

  // Số liệu tự động (không cần chấm tay)
  const n = all.length;
  const looked = all.filter((x) => x.rec.toolsCalled.includes('get_policy')).length;
  const rewritten = all.filter((x) => x.rec.policyQueries.some((q) => q !== x.rec.query)).length;
  const empty = all.filter((x) => !x.rec.reply).length;
  console.log(`Đã xuất ${shuffled.length} câu trả lời ra file chấm${suffix}. Thống kê dưới đây tính trên toàn bộ ${n} câu (${RUNS} lượt × ${TEST_ITEMS.length} câu).`);
  console.log(`- Có gọi get_policy: ${looked}/${n} (${((100 * looked) / n).toFixed(1)} %)`);
  console.log(`- LLM viết lại câu hỏi khi gọi get_policy: ${rewritten}/${looked}`);
  console.log(`- Trả lời rỗng / hết vòng: ${empty}`);
}

(EXPORT ? Promise.resolve(exportSheets()) : generate()).catch((err) => {
  console.error(err);
  process.exit(1);
});
