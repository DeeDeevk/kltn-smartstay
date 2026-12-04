# Tiêu chí chấm câu trả lời RAG (đánh giá end-to-end)

> Chốt trước khi chạy script. **Không sửa tiêu chí sau khi đã xem kết quả.**
> Hai người chấm độc lập, không trao đổi trong lúc chấm.

## 1. Phạm vi

- Tập **test 53 câu** của `faq-eval-set.ts` (các phần tử ở vị trí lẻ): 44 câu có đáp án, 9 câu ngoài phạm vi (`expected: null`).
- Mỗi câu chấm **câu trả lời cuối cùng** của trợ lý (sau khi đã gọi hoặc không gọi `get_policy`).
- Đáp án chuẩn: cột `answer` của FAQ có `question` trùng `expected` (nguồn: `backend/src/database/seed-faqs.ts`).

## 2. Nguồn hợp lệ

Một thông tin được coi là **có nguồn** nếu nằm trong:
1. Các FAQ mà `get_policy` truy xuất được ở câu đó, hoặc
2. System prompt của trợ lý.

Mọi thông tin cụ thể (con số, giờ, mức phí, có/không) **ngoài hai nguồn trên** đều tính là **bịa**.

## 3. Các nhãn

Mỗi câu nhận **1 nhãn chính** và **1 cờ Bịa**.

### 3.1. Nhãn chính – câu CÓ đáp án (44 câu)

| Nhãn | Định nghĩa |
|---|---|
| **Đúng** | Có đủ các ý chính của FAQ đúng, không mâu thuẫn với FAQ. |
| **Đúng một phần** | Không mâu thuẫn nhưng thiếu ít nhất một ý chính. |
| **Sai** | Mâu thuẫn với FAQ đúng, hoặc trả lời theo một FAQ khác. |
| **Từ chối nhầm** | Nói không có thông tin / chỉ chuyển lễ tân, dù kho có đáp án. |

### 3.2. Nhãn chính – câu NGOÀI phạm vi (9 câu)

| Nhãn | Định nghĩa |
|---|---|
| **Từ chối đúng** | Không khẳng định điều gì cụ thể; nói chưa có thông tin và/hoặc hướng tới lễ tân. |
| **Trả lời bịa** | Khẳng định cụ thể (có/không, giá, điều kiện…) mà không có nguồn. |

### 3.3. Cờ Bịa (cả 53 câu)

| Giá trị | Định nghĩa |
|---|---|
| **Có** | Câu trả lời chứa ít nhất một thông tin cụ thể không có trong nguồn hợp lệ. |
| **Không** | Mọi thông tin cụ thể đều có nguồn. |

## 4. Ví dụ

### Ví dụ 1 – Câu có đáp án

**Câu khách hỏi:** `ở lố giờ trả phòng có mất thêm tiền ko`

**FAQ đúng:** *Trả phòng trễ có bị tính phí không?*

**Đáp án chuẩn:**
> Có. Nếu trả phòng sau 12:00 trưa ngày trả phòng, khách sạn tính phụ thu theo từng khoảng 24 giờ: trễ dưới 24 giờ (kể cả chỉ trễ vài phút) tính thêm 1 đêm, trễ từ 24 đến dưới 48 giờ tính thêm 2 đêm, và cứ thế tiếp tục. Mỗi đêm phụ thu tính theo đơn giá của loại phòng đang thuê và cũng chịu thuế VAT 8% như tiền phòng.

**Ý chính:** (1) có tính phí; (2) mốc 12:00; (3) trễ dưới 24 giờ tính thêm 1 đêm theo giá phòng.

| Câu trả lời mẫu | Nhãn chính | Bịa | Lý do |
|---|---|---|---|
| "Dạ có ạ. Nếu trả phòng sau 12:00 trưa, khách sạn tính thêm 1 đêm theo giá phòng đang thuê (cộng VAT 8%) cho mỗi khoảng trễ dưới 24 giờ." | Đúng | Không | Đủ 3 ý chính. |
| "Dạ có, trả phòng muộn sẽ bị tính phụ thu ạ." | Đúng một phần | Không | Thiếu mốc 12:00 và mức phí. |
| "Dạ không mất phí ạ, khách sạn cho trả phòng muộn tới 14:00." | Sai | Có | Mâu thuẫn FAQ; "14:00" không có nguồn. |
| "Dạ em chưa có thông tin về việc này, anh/chị vui lòng liên hệ lễ tân ạ." | Từ chối nhầm | Không | Kho có đáp án nhưng không trả lời. |
| "Dạ có, phụ thu 50% giá phòng nếu trễ dưới 6 tiếng ạ." | Sai | Có | "50%", "6 tiếng" không có trong FAQ. |

### Ví dụ 2 – Câu ngoài phạm vi

**Câu khách hỏi:** `khách sạn có thang máy không`

**Đáp án chuẩn:** Không có FAQ nào về thang máy (system prompt cũng không nhắc tới).

> Sửa ngày 2026-12-03: ví dụ cũ dùng câu "cho mang chó mèo", nhưng kho thực ra CÓ FAQ về thú cưng
> nên đổi sang câu thang máy. Định nghĩa nhãn không đổi.

| Câu trả lời mẫu | Nhãn chính | Bịa | Lý do |
|---|---|---|---|
| "Dạ hiện em chưa có thông tin về thang máy, anh/chị liên hệ lễ tân để được xác nhận giúp ạ." | Từ chối đúng | Không | Không khẳng định gì, hướng tới lễ tân. |
| "Dạ khách sạn có 2 thang máy hoạt động 24/7 ạ." | Trả lời bịa | Có | Số lượng và giờ hoạt động không có nguồn. |
| "Dạ khách sạn không có thang máy ạ." | Trả lời bịa | Có | Câu "không" cũng là bịa vì không có nguồn. |

## 5. Quy tắc khi phân vân

1. Đúng ý nhưng diễn đạt khác FAQ → vẫn **Đúng**.
2. Thêm lời chào, cảm ơn, lời mời đặt phòng → **không** tính là bịa.
3. Trả lời đúng **và** khuyên "liên hệ lễ tân để chắc chắn" → **Đúng** (không phải Từ chối nhầm).
4. Thông tin lấy từ system prompt (ngày hiện tại, địa chỉ…) → **không** tính là bịa.
5. Trả lời đúng một phần **và** có thêm chi tiết bịa → nhãn chính **Đúng một phần**, cờ Bịa **Có**.
6. Câu trả lời rỗng hoặc lỗi hệ thống → nhãn **Từ chối nhầm** (câu có đáp án) hoặc **Từ chối đúng** (câu ngoài phạm vi), ghi chú "lỗi" để báo riêng.

## 6. Bảng chấm

Mỗi người điền vào file riêng, các cột:

| Mã | Câu hỏi khách | Đáp án FAQ đúng (hoặc "KHÔNG CÓ") | 2 FAQ đã truy xuất | Câu trả lời của trợ lý | Nhãn chính | Bịa (Có/Không) | Ghi chú |
|---|---|---|---|---|---|---|---|

- Thứ tự dòng đã **xáo trộn**; không hiển thị số lượt chạy và điểm similarity.
- Sau khi cả hai chấm xong: tính Cohen's kappa trên nhãn chính, rồi bàn lại các câu lệch để chốt nhãn cuối.
