import { BedDouble, CheckCircle2 } from 'lucide-react';

// Thẻ "đơn đã có phòng" ở bước nhận phòng — cùng kiểu với ô phòng đang được chọn trong
// AvailableRoomPicker để 2 trạng thái (đã xếp sẵn / tự chọn) nhìn đồng bộ.
export default function AssignedRoomNotice({ room, actionLabel }) {
  return (
    <div className="flex items-center gap-4 rounded-xl border border-blue-500 bg-blue-50 px-4 py-3">
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white">
        <BedDouble size={20} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold uppercase tracking-wider text-blue-500">
          Phòng đã xếp
        </p>
        <p className="text-lg font-bold text-gray-900">
          Phòng {room.roomNumber}
          {room.floor != null && (
            <span className="ml-2 text-xs font-medium text-gray-500">Tầng {room.floor}</span>
          )}
        </p>
        <p className="text-xs text-gray-500">Bấm "{actionLabel}" để hoàn tất.</p>
      </div>
      <CheckCircle2 size={20} className="shrink-0 text-blue-600" />
    </div>
  );
}
