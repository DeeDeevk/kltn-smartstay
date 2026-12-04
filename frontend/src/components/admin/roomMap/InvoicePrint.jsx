import { useEffect, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import formatCurrency from '../../../utils/formatCurrency';
import { formatDateOnly } from '../../../utils/formatDate';
import getBookingCode from '../../../utils/bookingCode';
import { VAT_RATE } from '../../../utils/vat';
import vndToWords from '../../../utils/vndToWords';

// Thông tin khách sạn in trên đầu hoá đơn — sửa tại đây khi đổi địa chỉ / hotline.
const HOTEL_INFO = {
  name: 'VIKA HOTEL',
  address: '12 Nguyễn Văn Bảo, Phường Hạnh Thông, Thành phố Hồ Chí Minh',
  phone: '1900 1234',
  email: 'support@vikahotel.vn',
};

const PAYMENT_METHOD_LABELS = {
  CASH: 'Tiền mặt',
  PAYOS: 'Chuyển khoản QR',
};

// CSS in chỉ có hiệu lực khi InvoicePrint đang được mount (thẻ <style> nằm trong component):
// - Lề @page = 0: Chrome/Edge chỉ in đầu trang/chân trang mặc định (ngày giờ, tiêu đề tab,
//   URL trang admin kèm mã đơn) vào vùng lề trang, lề 0 thì không còn chỗ để in. Lề 12mm
//   thật được chuyển vào padding của khối hoá đơn bên dưới (lặp lại ở mỗi trang).
// - Hoá đơn được portal thẳng ra <body>, nên khi in chỉ cần ẩn mọi con trực tiếp khác của
//   <body>: #root (toàn bộ app: sidebar, header, nội dung trang, toast...) lẫn các Modal
//   cũng portal ra <body>. Nhờ vậy đặt InvoicePrint ở trang nào hay trong modal nào cũng
//   in ra đúng 1 tờ hoá đơn, không phải gắn print:hidden khắp layout.
const PRINT_CSS = `
@page { size: A4; margin: 0; }
@media print {
  body > *:not([data-invoice-print]) { display: none !important; }
}
`;

// "04/12/2026 14:35" — ngày trước giờ sau (toLocaleString vi-VN mặc định in giờ trước).
function fmtDateTime(date) {
  const day = date.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const time = date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  return `${day} ${time}`;
}

// Số đêm giữa 2 ngày dạng "YYYY-MM-DD" — tính theo UTC để không bị lệch do múi giờ.
function countNights(checkInDate, checkOutDate) {
  const toUtc = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.max(0, Math.round((toUtc(checkOutDate) - toUtc(checkInDate)) / 86400000));
}

// Hoá đơn thanh toán khổ A4, đen trắng — chỉ hiện khi in (hidden print:block), màn
// hình vẫn giữ nguyên. Mọi số tổng (totalAmount, dueAmount, serviceTotal) do nơi gọi
// truyền vào để khớp tuyệt đối với số đang hiển thị trên màn hình, không tự tính lại:
// - AdminCheckoutPage: số xem trước lúc trả phòng (gồm cả dịch vụ vừa chọn chưa lưu).
// - BookingAdminDetailModal: in lại hoá đơn của đơn đã trả phòng, số lấy từ đơn đã lưu.
// Còn nợ (chưa thu đủ) thì tiêu đề là "Phiếu tạm tính", thu đủ rồi mới là "Hoá đơn thanh toán".
export default function InvoicePrint({
  booking,
  lateCheckout,
  invoice,
  extraItems = [],
  serviceTotal,
  totalAmount,
  dueAmount,
  // Số tiền lễ tân vừa thu lúc trả phòng (đã đếm đủ tiền mặt / đã xác nhận chuyển khoản)
  // và phương thức thu — 0 nếu chưa thu. Phần đã trả trước dùng booking.paymentMethod.
  collectedAmount = 0,
  collectedMethod,
  // true khi in lại hoá đơn của đơn đã trả phòng (từ trang Quản lý đặt phòng).
  reprint = false,
  staffName = '',
}) {
  // Giờ in phải là lúc bấm in chứ không phải lúc mở trang: cập nhật ngay trong sự kiện
  // beforeprint (bắt cả nút "In hoá đơn" lẫn Ctrl+P), flushSync để DOM kịp đổi trước khi
  // trình duyệt chụp bản in.
  const [printedAt, setPrintedAt] = useState(() => new Date());
  useEffect(() => {
    const handleBeforePrint = () => flushSync(() => setPrintedAt(new Date()));
    window.addEventListener('beforeprint', handleBeforePrint);
    return () => window.removeEventListener('beforeprint', handleBeforePrint);
  }, []);

  const guest = booking.guestInfo ?? {};
  const nights = countNights(booking.checkInDate, booking.checkOutDate);
  const vatPercent = Math.round(VAT_RATE * 100);

  // Đơn giá phòng = tiền phòng lúc đặt ÷ số đêm (giá loại phòng hiện tại có thể đã đổi);
  // thành tiền luôn lấy đúng invoice.roomAmount.
  const roomLines = [
    {
      key: 'room',
      name: `Tiền phòng ${booking.roomType?.name ?? ''}`.trim(),
      note: `${formatDateOnly(booking.checkInDate)} – ${formatDateOnly(booking.checkOutDate)}`,
      quantity: nights > 0 ? `${nights} đêm` : '1',
      unitPrice: nights > 0 ? Math.round(invoice.roomAmount / nights) : invoice.roomAmount,
      amount: invoice.roomAmount,
    },
  ];
  if (lateCheckout.isLate) {
    roomLines.push({
      key: 'late',
      name: 'Phụ thu trả phòng muộn',
      note: 'Trả phòng sau 12:00 ngày trả phòng theo kế hoạch',
      quantity: `${lateCheckout.nights} đêm`,
      unitPrice:
        lateCheckout.nights > 0
          ? Math.round(invoice.lateCheckoutFee / lateCheckout.nights)
          : invoice.lateCheckoutFee,
      amount: invoice.lateCheckoutFee,
    });
  }

  const serviceLines = [
    ...(booking.serviceItems ?? []).map((item, idx) => ({
      key: `rec-${item.bookingServiceId ?? idx}`,
      name: item.service?.name ?? 'Dịch vụ',
      quantity: [item.quantity, item.service?.unit].filter(Boolean).join(' '),
      unitPrice: item.unitPrice,
      amount: item.unitPrice * item.quantity,
    })),
    ...extraItems.map((item) => ({
      key: `new-${item.serviceId}`,
      name: item.name,
      note: 'Phát sinh khi trả phòng',
      quantity: [item.quantity, item.unit].filter(Boolean).join(' '),
      unitPrice: item.unitPrice,
      amount: item.unitPrice * item.quantity,
    })),
  ];

  const roomCharge = invoice.roomAmount + invoice.lateCheckoutFee;
  // Cộng các dòng trong bảng (trước giảm giá), để hoá đơn đọc liền mạch từ trên xuống:
  // Cộng tiền phòng & dịch vụ − Giảm giá + VAT = Tổng cộng.
  const subtotalBeforeDiscount = roomCharge + serviceTotal;
  const promoCode = booking.promotion?.code;
  const hasDiscount = invoice.discountAmount > 0;

  // Còn lại sau khi trừ cả phần vừa thu lúc trả phòng; còn nợ thì chỉ là phiếu tạm tính.
  const remaining = Math.max(0, dueAmount - collectedAmount);
  const isProvisional = remaining > 0;
  const paidLabel = reprint ? 'Đã thanh toán' : 'Đã thanh toán trước';
  const methodLabel = (method) => PAYMENT_METHOD_LABELS[method] ?? method;

  return createPortal(
    // data-invoice-print: mốc để PRINT_CSS giữ lại đúng khối này khi in.
    // p-[12mm] + box-decoration-clone: lề 12mm quanh hoá đơn, lặp lại ở đầu/cuối mỗi
    // trang khi hoá đơn dài sang nhiều trang (thay cho lề @page đã đặt về 0).
    <div data-invoice-print="" className="hidden p-[12mm] box-decoration-clone print:block">
      <style>{PRINT_CSS}</style>

      <article className="mx-auto w-full max-w-[186mm] font-sans text-[9.5pt] leading-normal text-black">
        {/* Đầu hoá đơn: thương hiệu bên trái, tiêu đề + số hoá đơn bên phải */}
        <header className="flex items-start justify-between gap-8 border-b-2 border-black pb-4">
          <div className="min-w-0">
            <p className="font-display text-[22pt] font-semibold leading-none tracking-[0.08em]">
              {HOTEL_INFO.name}
            </p>
            <p className="mt-2.5 text-gray-700">{HOTEL_INFO.address}</p>
            <p className="text-gray-700">
              Hotline: {HOTEL_INFO.phone} · Email: {HOTEL_INFO.email}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <h1 className="text-[15pt] font-extrabold uppercase leading-tight tracking-[0.06em]">
              {isProvisional ? 'Phiếu tạm tính' : 'Hoá đơn thanh toán'}
            </h1>
            {reprint && <p className="text-[8.5pt] italic text-gray-600">(Bản in lại)</p>}
            <dl className="mt-2 grid grid-cols-[auto_auto] justify-end gap-x-3 gap-y-0.5">
              <dt className="text-gray-600">Số hoá đơn</dt>
              <dd className="font-semibold tabular-nums">
                HD-{getBookingCode(booking.bookingId)}
              </dd>
              <dt className="text-gray-600">Ngày in</dt>
              <dd className="tabular-nums">{fmtDateTime(printedAt)}</dd>
              {/* In lại: người bấm in chưa chắc là người làm thủ tục trả phòng */}
              <dt className="text-gray-600">{reprint ? 'Người in' : 'Nhân viên lập'}</dt>
              <dd>{staffName}</dd>
            </dl>
          </div>
        </header>

        {/* Thông tin khách + thông tin lưu trú */}
        <section className="grid grid-cols-2 gap-10 pt-4">
          <div className="min-w-0">
            <SectionLabel>Khách hàng</SectionLabel>
            <p className="mt-1.5 text-[11pt] font-semibold">{guest.fullName}</p>
            <dl className="mt-1 grid grid-cols-[22mm_1fr] gap-y-0.5">
              <InfoRow label="Điện thoại" value={guest.phone} />
              {guest.email && <InfoRow label="Email" value={guest.email} />}
            </dl>
          </div>
          <div className="min-w-0">
            <SectionLabel>Thông tin lưu trú</SectionLabel>
            <dl className="mt-1.5 grid grid-cols-[26mm_1fr] gap-y-0.5">
              <InfoRow
                label="Phòng"
                value={
                  <>
                    <span className="font-semibold">{booking.room?.roomNumber}</span>
                    {booking.roomType?.name && ` · ${booking.roomType.name}`}
                  </>
                }
              />
              <InfoRow label="Mã đặt phòng" value={getBookingCode(booking.bookingId)} />
              <InfoRow
                label="Nhận – trả"
                value={`${formatDateOnly(booking.checkInDate)} – ${formatDateOnly(booking.checkOutDate)}`}
              />
              <InfoRow
                label="Số đêm"
                value={
                  lateCheckout.isLate
                    ? `${nights} đêm (+${lateCheckout.nights} đêm trả muộn)`
                    : `${nights} đêm`
                }
              />
            </dl>
          </div>
        </section>

        {/* Bảng chi tiết — tách nhóm chịu VAT / không chịu VAT cho khách dễ đối chiếu */}
        <table className="mt-4 w-full border-collapse">
          <thead>
            <tr className="border-y-[1.5px] border-black text-[8.5pt] uppercase tracking-[0.06em]">
              <th className="w-[9mm] py-2 text-center font-bold">STT</th>
              <th className="py-2 pl-2 text-left font-bold">Nội dung</th>
              <th className="w-[20mm] py-2 text-center font-bold">SL</th>
              <th className="w-[28mm] py-2 text-right font-bold">Đơn giá</th>
              <th className="w-[30mm] py-2 text-right font-bold">Thành tiền</th>
            </tr>
          </thead>
          <tbody>
            <GroupRow label={`Lưu trú (chịu VAT ${vatPercent}%)`} />
            {roomLines.map((line, idx) => (
              <LineRow key={line.key} no={idx + 1} line={line} />
            ))}
            {serviceLines.length > 0 && (
              <GroupRow label="Dịch vụ & minibar (không chịu VAT)" />
            )}
            {/* STT đánh tiếp nối sau các dòng tiền phòng */}
            {serviceLines.map((line, idx) => (
              <LineRow key={line.key} no={roomLines.length + idx + 1} line={line} />
            ))}
          </tbody>
        </table>

        {/* Phần kết (tổng tiền + chữ ký + lời cảm ơn) không bị tách trang: hoá đơn dài thì
            cả khối sang trang mới, để chữ ký luôn đi cùng số tiền. */}
        <div className="break-inside-avoid">
          {/* Khối tổng: bên trái phương thức + số tiền bằng chữ, bên phải các dòng tổng */}
          <section className="mt-4 flex items-start justify-between gap-10 border-t border-black pt-3">
            <div className="min-w-0 flex-1 space-y-3">
              {/* Ghi riêng từng khoản: trả trước bằng gì, thu lúc trả phòng bằng gì (khách có
                  thể trả trước qua PayOS rồi trả phụ thu bằng tiền mặt). */}
              <div>
                <SectionLabel>Thanh toán</SectionLabel>
                <div className="mt-1 space-y-0.5">
                  {invoice.paidAmount > 0 && (
                    <p>
                      {/* In lại: đơn có thể trả bằng nhiều phương thức, nhưng booking.paymentMethod
                          chỉ lưu phương thức của lần thu cuối cùng. */}
                      {reprint ? 'Phương thức (lần thu cuối)' : paidLabel}:{' '}
                      <span className="font-semibold">{methodLabel(booking.paymentMethod)}</span>
                    </p>
                  )}
                  {collectedAmount > 0 && (
                    <p>
                      Thu khi trả phòng:{' '}
                      <span className="font-semibold">{methodLabel(collectedMethod)}</span>
                    </p>
                  )}
                  {isProvisional && (
                    <p className="font-semibold">Chưa thanh toán phần còn lại</p>
                  )}
                </div>
              </div>
              <div>
                <SectionLabel>Tổng cộng bằng chữ</SectionLabel>
                <p className="mt-1 italic">{vndToWords(totalAmount)}</p>
              </div>
            </div>

            <dl className="flex w-[84mm] shrink-0 flex-col gap-1">
              <TotalRow
                label="Cộng tiền phòng & dịch vụ"
                value={formatCurrency(subtotalBeforeDiscount)}
              />
              {hasDiscount && (
                <TotalRow
                  label={promoCode ? `Giảm giá (mã ${promoCode})` : 'Giảm giá'}
                  value={`− ${formatCurrency(invoice.discountAmount)}`}
                />
              )}
              <TotalRow
                label={
                  <>
                    VAT {vatPercent}%{' '}
                    <span className="text-[8pt] text-gray-600">
                      {hasDiscount ? '(trên tiền phòng sau giảm giá)' : '(tính trên tiền phòng)'}
                    </span>
                  </>
                }
                value={formatCurrency(invoice.vatAmount)}
              />
              <div className="flex items-baseline justify-between border-t-[1.5px] border-black pt-1.5 text-[11pt] font-bold">
                <dt className="uppercase tracking-[0.04em]">Tổng cộng</dt>
                <dd className="tabular-nums">{formatCurrency(totalAmount)}</dd>
              </div>
              <TotalRow
                label={paidLabel}
                value={`− ${formatCurrency(invoice.paidAmount)}`}
              />
              {collectedAmount > 0 && (
                <TotalRow
                  label="Thu khi trả phòng"
                  value={`− ${formatCurrency(collectedAmount)}`}
                />
              )}
              <div className="mt-1 flex items-baseline justify-between border-[1.5px] border-black px-2.5 py-1.5">
                <dt className="text-[10pt] font-bold uppercase tracking-[0.06em]">Còn lại</dt>
                <dd className="text-[13pt] font-extrabold tabular-nums">
                  {formatCurrency(remaining)}
                </dd>
              </div>
            </dl>
          </section>

          {/* Chữ ký */}
          <section className="mt-7 grid grid-cols-2 text-center">
            <SignatureBox title="Khách hàng" name={guest.fullName} />
            {/* In lại: để trống tên cho lễ tân ký tay, vì người in chưa chắc là người thu tiền */}
            <SignatureBox title="Nhân viên lễ tân" name={reprint ? '' : staffName} />
          </section>

          <footer className="mt-6 border-t border-gray-400 pt-3 text-center">
            <p className="font-display text-[11pt] italic">
              Cảm ơn quý khách đã lưu trú tại Vika Hotel
            </p>
            <p className="mt-1 text-[8pt] text-gray-600">
              Hoá đơn này không thay thế hoá đơn GTGT điện tử.
            </p>
          </footer>
        </div>
      </article>
    </div>,
    document.body,
  );
}

function SectionLabel({ children }) {
  return (
    <p className="text-[8pt] font-bold uppercase tracking-[0.1em] text-gray-600">
      {children}
    </p>
  );
}

function InfoRow({ label, value }) {
  return (
    <>
      <dt className="text-gray-600">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
}

function GroupRow({ label }) {
  return (
    <tr className="break-inside-avoid">
      <td
        colSpan={5}
        className="pb-1 pl-2 pt-3 text-[8pt] font-bold uppercase tracking-[0.08em] text-gray-600"
      >
        {label}
      </td>
    </tr>
  );
}

function LineRow({ no, line }) {
  return (
    <tr className="break-inside-avoid border-b border-gray-300 align-top">
      <td className="py-1 text-center tabular-nums">{no}</td>
      <td className="py-1 pl-2">
        <span className="font-medium">{line.name}</span>
        {line.note && (
          <span className="block text-[8pt] text-gray-600">{line.note}</span>
        )}
      </td>
      <td className="py-1 text-center">{line.quantity}</td>
      <td className="py-1 text-right tabular-nums">{formatCurrency(line.unitPrice)}</td>
      <td className="py-1 text-right font-medium tabular-nums">
        {formatCurrency(line.amount)}
      </td>
    </tr>
  );
}

function TotalRow({ label, value }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-gray-700">{label}</dt>
      <dd className="whitespace-nowrap tabular-nums">{value}</dd>
    </div>
  );
}

function SignatureBox({ title, name }) {
  return (
    <div>
      <p className="font-bold uppercase tracking-[0.06em]">{title}</p>
      <p className="text-[8pt] italic text-gray-600">(Ký, ghi rõ họ tên)</p>
      <div className="h-[18mm]" />
      <p className="font-semibold">{name}</p>
    </div>
  );
}
