import { IsUUID } from 'class-validator';

// Phòng cụ thể lễ tân xếp cho đơn online (lúc xác nhận đơn / nút "Xếp phòng").
export class AssignRoomDto {
  @IsUUID()
  roomId!: string;
}
