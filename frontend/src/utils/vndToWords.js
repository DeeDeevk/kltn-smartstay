// Đọc số tiền VND thành chữ tiếng Việt theo cách ghi trên hoá đơn, VD:
// 1250000 -> "Một triệu hai trăm năm mươi nghìn đồng".
// Quy tắc đọc: "mười"/"mươi", "mốt" (21, 31...), "tư" (24, 34...), "lăm" (15, 25...),
// "lẻ" khi hàng chục bằng 0 (105 -> "một trăm lẻ năm"), và đọc đủ "không trăm" cho các
// nhóm 3 chữ số đứng sau nhóm đầu (1005000 -> "một triệu không trăm lẻ năm nghìn").

const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];

// Tên đơn vị cho từng nhóm 3 chữ số, tính từ phải sang trái.
const SCALES = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ'];

// Đọc 1 nhóm 3 chữ số (0-999). `full` = true khi nhóm này không phải nhóm đầu tiên
// bên trái, khi đó phải đọc cả "không trăm" / "lẻ" cho đúng giá trị.
function readGroup(group, full) {
  const hundreds = Math.floor(group / 100);
  const tens = Math.floor((group % 100) / 10);
  const units = group % 10;
  const words = [];

  if (hundreds > 0 || full) {
    words.push(DIGITS[hundreds], 'trăm');
  }

  if (tens === 0) {
    if (units > 0 && (hundreds > 0 || full)) words.push('lẻ');
  } else if (tens === 1) {
    words.push('mười');
  } else {
    words.push(DIGITS[tens], 'mươi');
  }

  if (units === 1 && tens > 1) words.push('mốt');
  else if (units === 4 && tens > 1) words.push('tư');
  else if (units === 5 && tens > 0) words.push('lăm');
  else if (units > 0) words.push(DIGITS[units]);

  return words.join(' ');
}

export default function vndToWords(amount) {
  let value = Math.round(Math.abs(Number(amount) || 0));
  if (value === 0) return 'Không đồng';

  // Tách thành các nhóm 3 chữ số, nhóm hàng đơn vị đứng đầu mảng.
  const groups = [];
  while (value > 0) {
    groups.push(value % 1000);
    value = Math.floor(value / 1000);
  }

  const parts = [];
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (groups[i] === 0) continue;
    const isLeading = i === groups.length - 1;
    parts.push(readGroup(groups[i], !isLeading), SCALES[i]);
  }

  const text = parts.filter(Boolean).join(' ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} đồng`;
}
