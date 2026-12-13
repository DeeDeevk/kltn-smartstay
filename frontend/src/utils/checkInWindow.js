// Khớp quy tắc backend checkIn(): chỉ nhận phòng từ ngày nhận phòng tới trước ngày trả phòng
// (so theo giờ Việt Nam; locale en-CA cho sẵn dạng YYYY-MM-DD giống checkInDate).
export function isWithinCheckInWindow(booking) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  return booking.checkInDate <= today && today < booking.checkOutDate;
}
