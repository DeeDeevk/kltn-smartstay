import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  EntityManager,
  In,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import Redis from 'ioredis';
import { Booking } from './entities/booking.entity';
import { BookingServiceItem } from './entities/booking-service-item.entity';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CreateWalkInBookingDto } from './dto/create-walk-in-booking.dto';
import { QueryBookingDto } from './dto/query-booking.dto';
import { QueryMyBookingDto } from './dto/query-my-booking.dto';
import { CheckInDto } from './dto/check-in.dto';
import { AssignRoomDto } from './dto/assign-room.dto';
import { CheckOutDto, CheckoutServiceItemDto } from './dto/check-out.dto';
import { AddServiceDto } from './dto/add-service.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { Room } from 'src/rooms/entities/room.entity';
import { RoomStatus } from 'src/common/enums/room-status.enum';
import { BookingStatus } from 'src/common/enums/booking-status.enum';
import { PaymentMethod } from 'src/common/enums/payment-method.enum';
import { PaymentStatus } from 'src/common/enums/payment-status.enum';
import { UserRole } from 'src/common/enums/user-role.enum';
import { RoomType } from 'src/room-types/entities/room-type.entity';
import { QueryRoomTypeDto } from 'src/room-types/dto/query-room-type.dto';
import { RoomTypeService } from 'src/room-types/room-type.service';
import { ServiceService } from 'src/services/service.service';
import { PromotionService } from 'src/promotions/promotion.service';
import { UserService } from 'src/users/user.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { ShiftAssignmentService } from '../shifts/shift-assignment.service';
import { PaymentTransactionService } from '../cash-ledger/payment-transaction.service';
import {
  NotificationService,
  NotificationType,
} from '../notifications/notification.service';
import { RefundRequestService } from '../refund-requests/refund-request.service';
import { todayInHotelTz } from 'src/common/utils/date.util';

const LOCK_TTL_MS = 5000;
// Thuế GTGT áp dụng cho dịch vụ lưu trú tại Việt Nam — chỉ tính trên tiền phòng, không
// tính trên dịch vụ đi kèm (đồ ăn, giặt ủi... đã có mức thuế/giá riêng).
// Export để module ai-agent tái dùng khi tính giá xem trước (propose_booking) thay vì
// khai báo lại cùng một con số ở hai nơi.
export const VAT_RATE = 0.08;
// Giờ trả phòng tiêu chuẩn: quá 12h trưa ngày check-out thì tính thêm đêm lưu trú.
const CHECKOUT_DEADLINE_HOUR = 12;
// Việt Nam không có giờ mùa hè, lệch cố định UTC+7 quanh năm — dùng để quy đổi "12h trưa
// giờ Việt Nam" ra mốc UTC tuyệt đối, độc lập với timezone của server chạy backend.
const VIETNAM_UTC_OFFSET_HOURS = 7;

interface Requester {
  userId: string;
  role: string;
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepo: Repository<Booking>,
    @InjectRepository(BookingServiceItem)
    private readonly bookingServiceItemRepo: Repository<BookingServiceItem>,
    @InjectRepository(Room)
    private readonly roomRepo: Repository<Room>,
    @Inject(REDIS_CLIENT) private readonly redisClient: Redis,
    private readonly roomTypeService: RoomTypeService,
    private readonly serviceService: ServiceService,
    private readonly promotionService: PromotionService,
    private readonly userService: UserService,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly shiftAssignmentService: ShiftAssignmentService,
    private readonly paymentTransactionService: PaymentTransactionService,
    private readonly notificationService: NotificationService,
    private readonly refundRequestService: RefundRequestService,
  ) {}

  // Lễ tân phải đang trong ca mới được nhận khách/trả phòng (thu tiền) hoặc huỷ đơn (huỷ
  // đơn đã thanh toán tạo yêu cầu hoàn tiền — cũng là hệ quả tài chính) — Admin không
  // được phân ca nên không áp dụng. action: truyền xuống assertOnDuty() để thông báo lỗi
  // đúng ngữ cảnh (không truyền thì giữ message mặc định "nhận/trả phòng" như cũ).
  private async assertStaffOnDuty(actor: Requester, action?: string) {
    if ((actor.role as UserRole) === UserRole.STAFF) {
      await this.shiftAssignmentService.assertOnDuty(actor.userId, action);
    }
  }

  // dùng chung cho checkOut và addService, phải gọi bên trong transaction của nơi gọi, và tự cập nhật booking.serviceItems trong bộ nhớ.
  private async saveServiceItems(
    manager: EntityManager,
    booking: Booking,
    items: CheckoutServiceItemDto[],
  ) {
    const ids = items.map((item) => item.serviceId);
    const services = await this.serviceService.findActiveByIds(ids);
    const byId = new Map(services.map((s) => [s.serviceId, s]));
    if (services.length !== new Set(ids).size) {
      throw new BadRequestException(
        'Một số dịch vụ không tồn tại hoặc đã ngưng cung cấp',
      );
    }
    const serviceItemRepo = manager.getRepository(BookingServiceItem);
    const newItems = await serviceItemRepo.save(
      items.map((item) =>
        serviceItemRepo.create({
          booking,
          service: byId.get(item.serviceId),
          quantity: item.quantity,
          unitPrice: byId.get(item.serviceId)!.price,
        }),
      ),
    );
    // Cập nhật thẳng vào bộ nhớ để toDetailResponse() bên dưới tính đúng ngay,
    // khỏi phải load lại từ DB.
    booking.serviceItems = [...booking.serviceItems, ...newItems];
  }

  async create(userId: string, dto: CreateBookingDto) {
    if (dto.checkIn < todayInHotelTz()) {
      throw new BadRequestException(
        'Ngày nhận phòng không được ở trong quá khứ',
      );
    }
    if (new Date(dto.checkIn) >= new Date(dto.checkOut)) {
      throw new BadRequestException('Ngày check-in phải trước ngày check-out');
    }

    const roomType = await this.roomTypeService.findActiveById(dto.roomTypeId);
    const user = await this.userService.findById(userId);
    const stayDates = this.getStayDates(dto.checkIn, dto.checkOut);

    const lockKeys = await this.acquireLocks(dto.roomTypeId, stayDates);
    try {
      const totalRooms = await this.countRoomsOfType(dto.roomTypeId);
      const overlapping = await this.countOverlappingBookings(
        dto.roomTypeId,
        dto.checkIn,
        dto.checkOut,
      );
      if (overlapping >= totalRooms) {
        throw new ConflictException(
          'Loại phòng đã hết trong khoảng ngày đã chọn',
        );
      }

      const extraServices = dto.extraServiceIds?.length
        ? await this.serviceService.findActiveByIds(dto.extraServiceIds)
        : [];
      if (extraServices.length !== (dto.extraServiceIds?.length ?? 0)) {
        throw new BadRequestException(
          'Một số dịch vụ đi kèm không tồn tại hoặc đã ngưng cung cấp',
        );
      }

      const nights = stayDates.length;
      const roomAmount = roomType.basePrice * nights;
      const serviceAmount = extraServices.reduce(
        (sum, service) => sum + service.price,
        0,
      );

      let promotionId: string | null = null;
      let discountAmount = 0;
      if (dto.promotionCode) {
        const result = await this.promotionService.validateCode(
          dto.promotionCode,
          {
            roomTypeId: dto.roomTypeId,
            checkIn: dto.checkIn,
            checkOut: dto.checkOut,
            roomAmount,
            serviceAmount,
          },
        );
        promotionId = result.promotion.promotionId;
        discountAmount = result.discountAmount;
      }

      const paymentMethod = dto.paymentMethod ?? PaymentMethod.CASH;
      const payosOrderCode =
        paymentMethod === PaymentMethod.PAYOS ? String(Date.now()) : null;

      // Lưu booking + service items trong 1 transaction: crash/lỗi giữa 2 lệnh save() rời
      // rạc trước đây có thể để lại đơn đã tạo nhưng thiếu dịch vụ đi kèm (hoặc ngược lại),
      // cùng kiểu lỗi mà checkOut() đã được vá — xem comment ở checkOut().
      const saved = await this.bookingRepo.manager.transaction(
        async (manager) => {
          const bookingRepo = manager.getRepository(Booking);
          const serviceItemRepo = manager.getRepository(BookingServiceItem);

          const booking = bookingRepo.create({
            user,
            roomType,
            room: null,
            checkInDate: dto.checkIn,
            checkOutDate: dto.checkOut,
            guestInfo: dto.guestInfo,
            promotion: promotionId ? { promotionId } : null,
            discountAmount,
            roomAmount,
            status: BookingStatus.PENDING,
            paymentMethod,
            paymentStatus: PaymentStatus.UNPAID,
            payosOrderCode,
          } as Partial<Booking>);
          const savedBooking = await bookingRepo.save(booking);

          if (extraServices.length > 0) {
            const items = extraServices.map((service) =>
              serviceItemRepo.create({
                booking: savedBooking,
                service,
                quantity: 1,
                unitPrice: service.price,
              }),
            );
            await serviceItemRepo.save(items);
          }
          return savedBooking;
        },
      );

      if (promotionId) {
        await this.promotionService.incrementUsage(promotionId);
      }

      const detail = this.toDetailResponse(
        await this.findByIdRaw(saved.bookingId),
      );
      void this.notificationService.notifyBooking(
        userId,
        NotificationType.BOOKING_CREATED,
        {
          bookingId: detail.bookingId,
          roomTypeName: roomType.name,
        },
      );
      this.realtimeGateway.emitBookingCreated({
        bookingId: detail.bookingId,
        guestName: dto.guestInfo?.fullName,
        checkIn: dto.checkIn,
        checkOut: dto.checkOut,
      });
      void this.notifyStaffOfNewBooking(userId, {
        bookingId: detail.bookingId,
        guestName: dto.guestInfo?.fullName,
        roomTypeName: roomType.name,
        checkIn: dto.checkIn,
        checkOut: dto.checkOut,
      });
      return detail;
    } finally {
      await this.releaseLocks(lockKeys);
    }
  }

  // Lễ tân tạo đơn cho khách vãng lai ngay tại quầy, gắn thẳng 1 phòng vật lý.
  // Đơn được tạo ở trạng thái CONFIRMED (đã xác nhận, chờ check-in). Người đăng nhập
  // (staff) được lưu vào booking.user vì khách vãng lai không có tài khoản.
  async createWalkIn(staffUserId: string, dto: CreateWalkInBookingDto) {
    if (new Date(dto.checkIn) >= new Date(dto.checkOut)) {
      throw new BadRequestException('Ngày check-in phải trước ngày check-out');
    }

    const room = await this.roomRepo.findOne({ where: { roomId: dto.roomId } });
    if (!room) {
      throw new NotFoundException('Không tìm thấy phòng');
    }
    if (room.status === RoomStatus.MAINTENANCE) {
      throw new BadRequestException('Phòng đang bảo trì, không thể nhận khách');
    }

    const staff = await this.userService.findById(staffUserId);
    const stayDates = this.getStayDates(dto.checkIn, dto.checkOut);
    const lockKeys = await this.acquireLocks(`room:${dto.roomId}`, stayDates);
    try {
      const overlapping = await this.countRoomOverlaps(
        dto.roomId,
        dto.checkIn,
        dto.checkOut,
      );
      if (overlapping > 0) {
        throw new ConflictException(
          'Phòng đã có lịch đặt giao với khoảng ngày này',
        );
      }

      const extraServices = dto.extraServiceIds?.length
        ? await this.serviceService.findActiveByIds(dto.extraServiceIds)
        : [];
      if (extraServices.length !== (dto.extraServiceIds?.length ?? 0)) {
        throw new BadRequestException(
          'Một số dịch vụ đi kèm không tồn tại hoặc đã ngưng cung cấp',
        );
      }

      const nights = stayDates.length;
      const roomAmount = room.roomType.basePrice * nights;

      // Gộp vào 1 transaction (giống create()/checkOut()): crash giữa lúc lưu đơn, đổi
      // trạng thái phòng và lưu dịch vụ đi kèm có thể để lại phòng "Đã giữ chỗ" mà
      // không có đơn tương ứng, hoặc đơn thiếu dịch vụ đã chọn.
      const willReserveRoom = room.status === RoomStatus.AVAILABLE;
      const saved = await this.bookingRepo.manager.transaction(
        async (manager) => {
          const bookingRepo = manager.getRepository(Booking);
          const roomRepo = manager.getRepository(Room);
          const serviceItemRepo = manager.getRepository(BookingServiceItem);

          const booking = bookingRepo.create({
            user: staff,
            staff,
            roomType: room.roomType,
            room,
            checkInDate: dto.checkIn,
            checkOutDate: dto.checkOut,
            guestInfo: dto.guestInfo,
            promotion: null,
            discountAmount: 0,
            roomAmount,
            status: BookingStatus.CONFIRMED,
            paymentMethod: dto.paymentMethod ?? PaymentMethod.CASH,
            paymentStatus: PaymentStatus.UNPAID,
            payosOrderCode: null,
          } as Partial<Booking>);
          const savedBooking = await bookingRepo.save(booking);

          // Phòng đã được giữ cho khách vãng lai -> đánh dấu "Đã giữ chỗ" để sơ đồ phòng
          // phản ánh đúng, tránh lễ tân khác đặt trùng. Chuyển AVAILABLE khi huỷ / OCCUPIED
          // khi check-in.
          if (willReserveRoom) {
            room.status = RoomStatus.RESERVED;
            await roomRepo.save(room);
          }

          if (extraServices.length > 0) {
            await serviceItemRepo.save(
              extraServices.map((service) =>
                serviceItemRepo.create({
                  booking: savedBooking,
                  service,
                  quantity: 1,
                  unitPrice: service.price,
                }),
              ),
            );
          }
          return savedBooking;
        },
      );

      if (willReserveRoom) {
        this.realtimeGateway.emitRoomStatusChanged({
          roomId: room.roomId,
          status: RoomStatus.RESERVED,
        });
      }

      return this.toDetailResponse(await this.findByIdRaw(saved.bookingId));
    } finally {
      await this.releaseLocks(lockKeys);
    }
  }

  // Danh sách loại phòng còn trống trong khoảng ngày cho trước, kèm số phòng còn trống
  // thật sự (đã trừ các booking đang giữ chỗ giao ngày) — dùng bởi ai-agent (search_rooms)
  // và bất kỳ nơi nào khác cần tìm phòng trống theo ngày thay vì chỉ theo status tĩnh.
  async findAvailableRoomTypes(
    checkIn: string,
    checkOut: string,
    guests?: number,
  ): Promise<Array<RoomType & { availableCount: number }>> {
    if (new Date(checkIn) >= new Date(checkOut)) {
      throw new BadRequestException('Ngày check-in phải trước ngày check-out');
    }

    const query: QueryRoomTypeDto = guests ? { capacity: guests } : {};
    const roomTypes = await this.roomTypeService.findAllActive(query);

    if (roomTypes.length === 0) return [];

    // 2 query gộp (thay vì 2 query cho mỗi loại phòng) — số query không tăng theo số
    // loại phòng.
    const roomTypeIds = roomTypes.map((roomType) => roomType.roomTypeId);
    const [totalRooms, overlapping] = await Promise.all([
      this.countRoomsByRoomType(roomTypeIds),
      this.countOverlappingBookingsByRoomType(roomTypeIds, checkIn, checkOut),
    ]);

    const available: Array<RoomType & { availableCount: number }> = [];
    for (const roomType of roomTypes) {
      const availableCount =
        (totalRooms.get(roomType.roomTypeId) ?? 0) -
        (overlapping.get(roomType.roomTypeId) ?? 0);
      if (availableCount > 0) {
        available.push({ ...roomType, availableCount });
      }
    }
    return available;
  }

  // Số phòng còn trống của 1 loại phòng cụ thể trong khoảng ngày — dùng bởi ai-agent
  // (check_availability, propose_booking) để xác nhận còn chỗ trước khi tư vấn/đặt.
  async getRoomTypeAvailability(
    roomTypeId: string,
    checkIn: string,
    checkOut: string,
  ): Promise<{
    roomType: RoomType;
    availableCount: number;
    available: boolean;
  }> {
    if (new Date(checkIn) >= new Date(checkOut)) {
      throw new BadRequestException('Ngày check-in phải trước ngày check-out');
    }

    const roomType = await this.roomTypeService.findActiveById(roomTypeId);
    const totalRooms = await this.countRoomsOfType(roomTypeId);
    const overlapping = await this.countOverlappingBookings(
      roomTypeId,
      checkIn,
      checkOut,
    );
    const availableCount = Math.max(0, totalRooms - overlapping);
    return { roomType, availableCount, available: availableCount > 0 };
  }

  // Dữ liệu cho dải thống kê + khung "Đơn chờ xếp phòng" trên Sơ đồ phòng. Đơn online
  // chỉ giữ chỗ theo LOẠI phòng (chưa gắn phòng vật lý tới lúc check-in), nên sơ đồ
  // từng phòng không thấy được — phần này hiển thị chúng theo loại phòng. Dùng lại
  // đúng countRoomsByRoomType + overlappingBookingsQuery của luồng tạo đơn, để số
  // "còn trống" ở đây khớp với số mà khoá Redis ở create() kiểm tra.
  async getRoomMapSummary(checkIn?: string, checkOut?: string) {
    // Không truyền đủ khoảng ngày -> mặc định đêm hôm nay.
    const from = checkIn && checkOut ? checkIn : todayInHotelTz();
    const to = checkIn && checkOut ? checkOut : this.addDays(from, 1);
    if (from >= to) {
      throw new BadRequestException('Ngày check-in phải trước ngày check-out');
    }

    const roomTypes = await this.roomTypeService.findAllActive({});
    const roomTypeIds = roomTypes.map((roomType) => roomType.roomTypeId);
    if (roomTypeIds.length === 0) {
      return {
        checkIn: from,
        checkOut: to,
        roomTypes: [],
        unassignedBookings: [],
      };
    }

    // shortcut: lấy toàn bộ đơn chưa xếp phòng trong khoảng (không phân trang) — đủ cho
    // 1 khách sạn; nếu khoảng ngày dài cho ra hàng trăm đơn thì thêm phân trang.
    const [totals, booked, unassigned] = await Promise.all([
      this.countRoomsByRoomType(roomTypeIds),
      this.countOverlappingBookingsByRoomType(roomTypeIds, from, to),
      this.overlappingBookingsQuery(from, to)
        .leftJoin('booking.room', 'assignedRoom')
        .andWhere('assignedRoom.roomId IS NULL')
        .addSelect(['roomType.roomTypeId', 'roomType.name'])
        .orderBy('booking.checkInDate', 'ASC')
        .getMany(),
    ]);

    const unassignedByType = new Map<string, number>();
    for (const b of unassigned) {
      const id = b.roomType.roomTypeId;
      unassignedByType.set(id, (unassignedByType.get(id) ?? 0) + 1);
    }

    return {
      checkIn: from,
      checkOut: to,
      roomTypes: roomTypes.map((roomType) => {
        const total = totals.get(roomType.roomTypeId) ?? 0;
        const bookedCount = booked.get(roomType.roomTypeId) ?? 0;
        return {
          roomTypeId: roomType.roomTypeId,
          name: roomType.name,
          total,
          booked: bookedCount,
          available: Math.max(0, total - bookedCount),
          unassigned: unassignedByType.get(roomType.roomTypeId) ?? 0,
        };
      }),
      unassignedBookings: unassigned.map((b) => ({
        bookingId: b.bookingId,
        guestName: b.guestInfo?.fullName ?? null,
        roomTypeId: b.roomType.roomTypeId,
        roomTypeName: b.roomType.name,
        checkIn: b.checkInDate,
        checkOut: b.checkOutDate,
        status: b.status,
        paymentMethod: b.paymentMethod,
        paymentStatus: b.paymentStatus,
      })),
    };
  }

  // 'YYYY-MM-DD' + n ngày, tính theo UTC để không lệch múi giờ.
  private addDays(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  async findAll(query: QueryBookingDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const qb = this.filterQuery();

    if (query.status) {
      qb.andWhere('booking.status = :status', { status: query.status });
    }
    if (query.statuses?.trim()) {
      const list = query.statuses
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is BookingStatus =>
          (Object.values(BookingStatus) as string[]).includes(s),
        );
      if (list.length > 0) {
        qb.andWhere('booking.status IN (:...statusList)', { statusList: list });
      }
    }
    if (query.roomId) {
      qb.andWhere('room.roomId = :roomId', { roomId: query.roomId });
    }
    if (query.assignableRoomId) {
      const target = await this.roomRepo.findOne({
        where: { roomId: query.assignableRoomId },
      });
      if (!target) {
        throw new NotFoundException('Không tìm thấy phòng');
      }
      qb.andWhere(
        new Brackets((w) => {
          w.where('room.roomId = :assignRoomId', {
            assignRoomId: query.assignableRoomId,
          }).orWhere(
            new Brackets((inner) => {
              inner
                .where('room.roomId IS NULL')
                .andWhere('roomType.roomTypeId = :assignRoomTypeId', {
                  assignRoomTypeId: target.roomType.roomTypeId,
                })
                .andWhere('booking.status IN (:...assignStatuses)', {
                  assignStatuses: [
                    BookingStatus.PENDING,
                    BookingStatus.CONFIRMED,
                  ],
                });
            }),
          );
        }),
      );
    }
    if (query.checkIn) {
      qb.andWhere('booking.checkInDate >= :checkIn', {
        checkIn: query.checkIn,
      });
    }
    if (query.checkOut) {
      qb.andWhere('booking.checkOutDate <= :checkOut', {
        checkOut: query.checkOut,
      });
    }
    if (query.search?.trim()) {
      // Mã đơn hiển thị = 8 ký tự đầu UUID (viết hoa) -> so khớp prefix, bỏ tiền tố "BK-".
      const raw = query.search.trim();
      const codePrefix = raw.replace(/^bk-/i, '').toLowerCase();
      qb.andWhere(
        new Brackets((w) => {
          w.where('CAST(booking.bookingId AS TEXT) ILIKE :codePrefix', {
            codePrefix: `${codePrefix}%`,
          })
            .orWhere("booking.guestInfo->>'fullName' ILIKE :kw", {
              kw: `%${raw}%`,
            })
            .orWhere("booking.guestInfo->>'email' ILIKE :kw", {
              kw: `%${raw}%`,
            });
        }),
      );
    }

    return this.paginate(qb, page, limit);
  }

  async findMyBookings(userId: string, query: QueryMyBookingDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const qb = this.filterQuery().where('user.userId = :userId', { userId });

    if (query.status) {
      qb.andWhere('booking.status = :status', { status: query.status });
    }

    return this.paginate(qb, page, limit);
  }

  // Chỉ endpoint chi tiết 1 đơn (GET /bookings/:id) mới đính kèm refundRequest — query riêng
  // theo bookingId (KAN-121), KHÔNG join sẵn vào toDetailResponse() (dùng chung bởi nhiều
  // chỗ khác như create()/checkIn()/checkOut()...) để tránh tốn thêm 1 query cho mọi lần đó
  // trong khi phần lớn không cần tới dữ liệu này.
  async findById(bookingId: string, requester: Requester) {
    const booking = await this.findByIdRaw(bookingId);
    this.assertCanView(booking, requester);
    const refundRequest =
      await this.refundRequestService.findByBookingId(bookingId);
    return { ...this.toDetailResponse(booking), refundRequest };
  }

  // Tra cứu đơn của MỘT ngày cụ thể, dùng cho trợ lý AI trả lời "hôm nay có bao nhiêu
  // khách nhận phòng", "ngày 20/9 có đơn nào"...
  // - arrival: đơn nhận phòng đúng ngày đó
  // - departure: đơn trả phòng đúng ngày đó
  // - staying: đơn đang lưu trú qua ngày đó (nhận trước/đúng ngày, trả sau ngày đó)
  // - created: đơn được tạo trong ngày đó
  // requesterUserId có giá trị (khách hàng) thì CHỈ trả đơn của chính họ — lễ tân/admin
  // truyền undefined để xem toàn bộ đơn của khách sạn.
  async findByDateForAgent(input: {
    date: string;
    dateType: 'arrival' | 'departure' | 'staying' | 'created';
    status?: BookingStatus;
    requesterUserId?: string;
    limit: number;
  }) {
    const qb = this.baseQuery();

    switch (input.dateType) {
      case 'departure':
        qb.where('booking.checkOutDate = :date', { date: input.date });
        break;
      case 'staying':
        qb.where('booking.checkInDate <= :date', { date: input.date }).andWhere(
          'booking.checkOutDate > :date',
          { date: input.date },
        );
        break;
      case 'created':
        // createdAt là timestamp không timezone, session Postgres đã được đặt cùng múi
        // giờ với Node (xem app.module) nên so theo ngày địa phương là đúng.
        qb.where('CAST(booking.createdAt AS DATE) = :date', {
          date: input.date,
        });
        break;
      default:
        qb.where('booking.checkInDate = :date', { date: input.date });
    }

    if (input.status) {
      qb.andWhere('booking.status = :status', { status: input.status });
    }
    if (input.requesterUserId) {
      qb.andWhere('user.userId = :requesterUserId', {
        requesterUserId: input.requesterUserId,
      });
    }

    const total = await qb.clone().getCount();
    const bookings = await qb
      .orderBy('booking.checkInDate', 'ASC')
      .addOrderBy('booking.createdAt', 'ASC')
      .take(input.limit)
      .getMany();

    const statusCounts: Record<string, number> = {};
    for (const booking of bookings) {
      statusCounts[booking.status] = (statusCounts[booking.status] ?? 0) + 1;
    }

    return {
      total,
      statusCounts,
      bookings: bookings.map((booking) => {
        const detail = this.toDetailResponse(booking);
        return {
          bookingId: booking.bookingId,
          guestName: booking.guestInfo?.fullName ?? null,
          guestPhone: booking.guestInfo?.phone ?? null,
          roomTypeName: booking.roomType?.name ?? null,
          roomNumber: booking.room?.roomNumber ?? null,
          checkInDate: booking.checkInDate,
          checkOutDate: booking.checkOutDate,
          status: booking.status,
          paymentStatus: booking.paymentStatus,
          paymentMethod: booking.paymentMethod,
          totalAmount: detail.totalAmount,
          dueAmount: detail.dueAmount,
        };
      }),
    };
  }

  // Cấp 1 mã orderCode PayOS mới cho booking (ghi đè mã cũ) — dùng khi lễ tân tạo
  // link chuyển khoản thu phần còn lại lúc trả phòng, và khi khách thanh toán lại sau
  // khi link cũ hết hạn/bị huỷ. Đơn đang FAILED (link cũ hết hạn) được đưa về UNPAID
  // để lần hết hạn của link MỚI vẫn được báo "thanh toán thất bại" đúng 1 lần (xem
  // markFailedByOrderCode). Không đụng tới đơn PAID (thu thêm lúc trả phòng).
  async assignFreshPayosOrderCode(bookingId: string): Promise<string> {
    const booking = await this.findByIdRaw(bookingId);
    booking.payosOrderCode = String(Date.now());
    if (booking.paymentStatus === PaymentStatus.FAILED) {
      booking.paymentStatus = PaymentStatus.UNPAID;
    }
    await this.bookingRepo.save(booking);
    return booking.payosOrderCode;
  }

  // Lễ tân xác nhận đơn online và xếp luôn 1 phòng cụ thể cho khách.
  async confirm(bookingId: string, dto: AssignRoomDto) {
    const booking = await this.findByIdRaw(bookingId);
    if (booking.status !== BookingStatus.PENDING) {
      throw new BadRequestException('Đơn không ở trạng thái chờ xác nhận');
    }
    await this.saveAssignedRoom(booking, dto.roomId, BookingStatus.CONFIRMED);
    this.realtimeGateway.emitBookingUpdatedForCustomer(booking.user.userId, {
      bookingId: booking.bookingId,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    });
    void this.notificationService.notifyBooking(
      booking.user.userId,
      NotificationType.BOOKING_CONFIRMED,
      {
        bookingId: booking.bookingId,
        roomTypeName: booking.roomType?.name,
      },
    );
    return this.toDetailResponse(booking);
  }

  // Xếp phòng cho đơn đã CONFIRMED nhưng chưa có phòng — chủ yếu đơn PayOS (tự xác nhận
  // khi thanh toán, không qua bước lễ tân xác nhận) hoặc đơn xác nhận trước khi có tính năng này.
  async assignRoom(bookingId: string, dto: AssignRoomDto) {
    const booking = await this.findByIdRaw(bookingId);
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException(
        'Chỉ xếp phòng cho đơn đã xác nhận và chưa nhận phòng',
      );
    }
    // Không cho đổi phòng ở đây: đơn walk-in đang giữ phòng RESERVED, đổi đi sẽ kẹt phòng cũ.
    if (booking.room) {
      throw new BadRequestException('Đơn đã được xếp phòng');
    }
    await this.saveAssignedRoom(booking, dto.roomId, BookingStatus.CONFIRMED);
    return this.toDetailResponse(booking);
  }

  // Gắn phòng vào đơn để Sơ đồ phòng (lọc theo ngày) thấy phòng "Đã đặt" đúng các đêm
  // của đơn. KHÔNG đổi trạng thái thật của phòng: đơn có thể đặt trước nhiều ngày, đổi
  // sang RESERVED sẽ khoá phòng cả những đêm nó còn trống.
  private async saveAssignedRoom(
    booking: Booking,
    roomId: string,
    status: BookingStatus,
  ) {
    const room = await this.roomRepo.findOne({ where: { roomId } });
    if (!room) {
      throw new NotFoundException('Không tìm thấy phòng');
    }
    if (room.roomType.roomTypeId !== booking.roomType.roomTypeId) {
      throw new BadRequestException('Phòng không thuộc loại phòng của đơn đặt');
    }
    if (room.status === RoomStatus.MAINTENANCE) {
      throw new BadRequestException('Phòng đang bảo trì');
    }

    // Cùng khoá với createWalkIn() để 2 lễ tân không gán trùng 1 phòng cùng lúc.
    const lockKeys = await this.acquireLocks(
      `room:${roomId}`,
      this.getStayDates(booking.checkInDate, booking.checkOutDate),
    );
    try {
      const overlapping = await this.countRoomOverlaps(
        roomId,
        booking.checkInDate,
        booking.checkOutDate,
        booking.bookingId,
      );
      if (overlapping > 0) {
        throw new ConflictException(
          'Phòng đã có lịch đặt giao với khoảng ngày này',
        );
      }
      booking.room = room;
      booking.status = status;
      await this.bookingRepo.save(booking);
    } finally {
      await this.releaseLocks(lockKeys);
    }
    // Trạng thái phòng không đổi, nhưng sơ đồ phòng của lễ tân khác cần tải lại nhãn "Đã đặt".
    this.realtimeGateway.emitRoomStatusChanged({
      roomId: room.roomId,
      status: room.status,
    });
  }

  // staffUserId: lễ tân đang thực hiện check-in — thời điểm này khách được phục
  // vụ và đơn CASH được thu tiền, nên quy doanh thu của đơn về người này (ghi đè
  // người tạo đơn nếu khác).
  async checkIn(bookingId: string, dto: CheckInDto, actor: Requester) {
    await this.assertStaffOnDuty(actor);
    const staffUserId = actor.userId;
    const booking = await this.findByIdRaw(bookingId);
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException(
        'Đơn phải ở trạng thái đã xác nhận trước khi check-in',
      );
    }
    // Không nhận khách trước ngày nhận phòng; đến trễ vẫn nhận (tính đủ số đêm đã đặt)
    // nhưng từ ngày trả phòng trở đi thì đơn coi như khách không đến.
    const today = todayInHotelTz();
    if (today < booking.checkInDate) {
      throw new BadRequestException(
        `Chưa đến ngày nhận phòng (${booking.checkInDate}), chưa thể check-in`,
      );
    }
    if (today >= booking.checkOutDate) {
      throw new BadRequestException(
        `Đơn đã quá ngày trả phòng (${booking.checkOutDate}), không thể check-in`,
      );
    }
    // Đơn PAYOS phải thanh toán online xong (webhook/sync xác nhận PAID) mới cho
    // check-in — khác đơn CASH được lễ tân thu tiền mặt trực tiếp lúc check-in.
    if (
      booking.paymentMethod === PaymentMethod.PAYOS &&
      booking.paymentStatus !== PaymentStatus.PAID
    ) {
      throw new BadRequestException(
        'Đơn thanh toán online chưa được thanh toán, không thể check-in',
      );
    }

    const room = await this.roomRepo.findOne({
      where: { roomId: dto.roomId },
    });
    if (!room) {
      throw new NotFoundException('Không tìm thấy phòng');
    }
    if (room.roomType.roomTypeId !== booking.roomType.roomTypeId) {
      throw new BadRequestException('Phòng không thuộc loại phòng của đơn đặt');
    }
    // RESERVED chỉ hợp lệ khi phòng đang được giữ cho CHÍNH đơn này (walk-in) — phòng
    // RESERVED của đơn khác thì không được lấy.
    const allowedStatuses =
      booking.room?.roomId === room.roomId
        ? [RoomStatus.AVAILABLE, RoomStatus.RESERVED]
        : [RoomStatus.AVAILABLE];
    if (!allowedStatuses.includes(room.status)) {
      throw new BadRequestException('Phòng không sẵn sàng');
    }
    // Phòng trống lúc này vẫn có thể đã được xếp cho đơn online khác cùng đêm.
    const overlapping = await this.countRoomOverlaps(
      room.roomId,
      booking.checkInDate,
      booking.checkOutDate,
      booking.bookingId,
    );
    if (overlapping > 0) {
      throw new ConflictException(
        'Phòng đã được xếp cho đơn khác trong khoảng ngày này',
      );
    }

    const staff = await this.userService.findById(staffUserId);

    // Đổi trạng thái phòng, đổi trạng thái đơn và ghi sổ thu tiền mặt được gộp trong 1
    // transaction (giống checkOut()): crash giữa chừng trước đây có thể để phòng đã
    // OCCUPIED nhưng đơn chưa lưu CHECKED_IN, hoặc thu tiền không khớp trạng thái đơn.
    await this.bookingRepo.manager.transaction(async (manager) => {
      const bookingRepo = manager.getRepository(Booking);
      const roomRepo = manager.getRepository(Room);

      // UPDATE có điều kiện thay cho save(): kiểm tra ở trên nằm ngoài transaction nên 2
      // lễ tân cùng chọn 1 phòng đều qua được. Câu UPDATE này nguyên tử ở DB — chỉ người
      // đầu tiên đổi được trạng thái, người sau nhận affected = 0 và cả transaction rollback.
      const { affected } = await roomRepo.update(
        { roomId: room.roomId, status: In(allowedStatuses) },
        { status: RoomStatus.OCCUPIED },
      );
      if (!affected) {
        throw new ConflictException(
          'Phòng vừa được xếp cho khách khác, vui lòng chọn phòng khác',
        );
      }
      room.status = RoomStatus.OCCUPIED;

      booking.room = room;
      booking.status = BookingStatus.CHECKED_IN;
      booking.staff = staff;
      // Đơn CASH được lễ tân thu tiền mặt trực tiếp ngay lúc check-in (khác đơn PayOS đã
      // có luồng xác nhận thanh toán riêng qua webhook/sync) — đánh dấu đã thanh toán luôn.
      let cashCollected = 0;
      if (
        booking.paymentMethod === PaymentMethod.CASH &&
        booking.paymentStatus !== PaymentStatus.PAID
      ) {
        const totalAmount = this.toDetailResponse(booking).totalAmount;
        cashCollected = totalAmount - booking.paidAmount;
        booking.paymentStatus = PaymentStatus.PAID;
        booking.paidAmount = totalAmount;
      }
      await bookingRepo.save(booking);
      await this.paymentTransactionService.record(
        {
          bookingId: booking.bookingId,
          amount: cashCollected,
          method: PaymentMethod.CASH,
          collectedByUserId: staffUserId,
        },
        manager,
      );
    });

    // Bắn socket SAU commit: bắn trong transaction thì client gọi lại API trước khi dữ
    // liệu được commit và đọc phải số liệu cũ (sơ đồ phòng, doanh thu nhân viên...).
    this.realtimeGateway.emitRoomStatusChanged({
      roomId: room.roomId,
      status: room.status,
    });
    this.realtimeGateway.emitBookingUpdatedForCustomer(booking.user.userId, {
      bookingId: booking.bookingId,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    });

    // Sau khi transaction commit — tránh thông báo cho lần check-in bị rollback.
    void this.notificationService.notifyBooking(
      booking.user.userId,
      NotificationType.BOOKING_CHECKED_IN,
      {
        bookingId: booking.bookingId,
        roomTypeName: booking.roomType?.name,
      },
    );

    return this.toDetailResponse(booking);
  }

  // Toàn bộ thao tác ghi (thêm dịch vụ, chốt phụ thu trả muộn, đổi trạng thái đơn,
  // đổi trạng thái phòng) được gộp trong 1 transaction — trước đây là các lệnh save()
  // rời rạc, lỗi/crash giữa chừng có thể để lại đơn CHECKED_OUT nhưng phòng vẫn OCCUPIED
  // (hoặc ngược lại), sai lệch vĩnh viễn giữa Sơ đồ phòng và trạng thái đơn thật.
  async checkOut(bookingId: string, dto: CheckOutDto, actor: Requester) {
    await this.assertStaffOnDuty(actor);
    const result = await this.bookingRepo.manager.transaction(
      async (manager) => {
        const bookingRepo = manager.getRepository(Booking);
        const roomRepo = manager.getRepository(Room);

        const booking = await bookingRepo.findOne({ where: { bookingId } });
        if (!booking) {
          throw new NotFoundException('Không tìm thấy đơn đặt phòng');
        }
        if (booking.status !== BookingStatus.CHECKED_IN) {
          throw new BadRequestException(
            'Đơn phải ở trạng thái đang lưu trú trước khi check-out',
          );
        }

        // Ghi nhận dịch vụ / minibar khách tiêu dùng thêm ngay lúc trả phòng.
        if (dto.extraServices?.length) {
          await this.saveServiceItems(manager, booking, dto.extraServices);
        }

        // Chốt phụ thu trả phòng muộn tại thời điểm này.
        const late = this.computeLateCheckout(booking);
        booking.lateNights = late.nights;
        booking.lateCheckoutFee = late.fee;
        booking.status = BookingStatus.CHECKED_OUT;

        let collected = 0;
        if (dto.markPaid) {
          const totalAmount = this.toDetailResponse(booking).totalAmount;
          collected = totalAmount - booking.paidAmount;
          booking.paymentStatus = PaymentStatus.PAID;
          booking.paidAmount = totalAmount;
          if (dto.paymentMethod) {
            booking.paymentMethod = dto.paymentMethod;
          }
        }
        await bookingRepo.save(booking);
        // Phần còn lại thu lúc trả phòng tính cho lễ tân đang làm check-out.
        await this.paymentTransactionService.record(
          {
            bookingId: booking.bookingId,
            amount: collected,
            method: dto.paymentMethod ?? booking.paymentMethod,
            collectedByUserId: actor.userId,
          },
          manager,
        );

        if (booking.room) {
          booking.room.status = RoomStatus.CLEANING;
          await roomRepo.save(booking.room);
        }

        const finalDetail = this.toDetailResponse(booking);
        return {
          customerUserId: booking.user.userId,
          roomId: booking.room?.roomId ?? null,
          booking: finalDetail,
          finalInvoice: {
            roomAmount: booking.roomAmount,
            lateNights: late.nights,
            lateCheckoutFee: late.fee,
            serviceAmount: finalDetail.serviceAmount,
            discountAmount: booking.discountAmount,
            vatAmount: finalDetail.vatAmount,
            totalAmount: finalDetail.totalAmount,
            paidAmount: finalDetail.paidAmount,
            dueAmount: finalDetail.dueAmount,
          },
        };
      },
    );

    const { customerUserId, roomId, ...response } = result;

    // Bắn socket SAU commit (xem checkIn()) — tránh client đọc phải số liệu cũ.
    this.realtimeGateway.emitBookingUpdatedForCustomer(customerUserId, {
      bookingId: response.booking.bookingId,
      status: response.booking.status,
      paymentStatus: response.booking.paymentStatus,
    });
    if (roomId) {
      this.realtimeGateway.emitRoomStatusChanged({
        roomId,
        status: RoomStatus.CLEANING,
      });
    }

    // Sau khi transaction commit — tránh tạo thông báo cho lần trả phòng bị rollback.
    void this.notificationService.notifyBooking(
      customerUserId,
      NotificationType.BOOKING_CHECKED_OUT,
      {
        bookingId: response.booking.bookingId,
        roomTypeName: response.booking.roomType?.name,
      },
    );
    return response;
  }

  // Lễ tân ghi dịch vụ khách dùng trong lúc ở — cùng transaction + kiểm tra ca như checkOut.
  async addService(bookingId: string, dto: AddServiceDto, actor: Requester) {
    await this.assertStaffOnDuty(actor, 'thêm dịch vụ');
    const result = await this.bookingRepo.manager.transaction(
      async (manager) => {
        const bookingRepo = manager.getRepository(Booking);

        const booking = await bookingRepo.findOne({ where: { bookingId } });
        if (!booking) {
          throw new NotFoundException('Không tìm thấy đơn đặt phòng');
        }
        if (booking.status !== BookingStatus.CHECKED_IN) {
          throw new BadRequestException(
            'Chỉ có thể thêm dịch vụ khi khách đang lưu trú',
          );
        }

        await this.saveServiceItems(manager, booking, dto.items);
        return this.toDetailResponse(booking);
      },
    );
    // Đơn CHECKED_IN đã được tính doanh thu -> dịch vụ thêm vào phải hiện ngay ở báo cáo.
    this.realtimeGateway.emitBookingServicesChanged({ bookingId });
    return result;
  }

  async cancel(bookingId: string, requester: Requester, dto: CancelBookingDto) {
    await this.assertStaffOnDuty(requester, 'huỷ đơn');
    const booking = await this.findByIdRaw(bookingId);
    this.assertCanView(booking, requester);

    if (
      booking.status !== BookingStatus.PENDING &&
      booking.status !== BookingStatus.CONFIRMED
    ) {
      throw new BadRequestException('Không thể huỷ đơn ở trạng thái hiện tại');
    }

    booking.status = BookingStatus.CANCELLED;
    booking.cancelReason = dto.reason;

    // Lưu đơn + nhả phòng (nếu đã gán) trong 1 transaction — huỷ đơn walk-in đã check-in
    // lỡ crash giữa chừng trước đây có thể để phòng kẹt ở OCCUPIED/RESERVED dù đơn đã
    // CANCELLED, không ai còn thấy để xử lý tay.
    await this.bookingRepo.manager.transaction(async (manager) => {
      const bookingRepo = manager.getRepository(Booking);
      const roomRepo = manager.getRepository(Room);

      await bookingRepo.save(booking);

      // Chỉ walk-in (có staff từ lúc tạo) mới đổi phòng sang RESERVED. Đơn online đã
      // xếp phòng không đụng trạng thái phòng — nhả ra sẽ làm hỏng phòng của khách khác.
      if (booking.staff && booking.room?.status === RoomStatus.RESERVED) {
        booking.room.status = RoomStatus.AVAILABLE;
        await roomRepo.save(booking.room);
      }
    });

    if (booking.room) {
      this.realtimeGateway.emitRoomStatusChanged({
        roomId: booking.room.roomId,
        status: booking.room.status,
      });
    }
    // Lễ tân/admin đang mở Sơ đồ phòng cần biết để số "còn trống" của loại phòng tăng
    // lại và đơn biến khỏi "Đơn chờ xếp phòng" (đơn online chưa gắn phòng nên không có
    // room:status-changed nào được bắn).
    this.realtimeGateway.emitBookingCancelled({
      bookingId: booking.bookingId,
      roomTypeId: booking.roomType?.roomTypeId,
      guestName: booking.guestInfo?.fullName,
    });

    this.realtimeGateway.emitBookingUpdatedForCustomer(booking.user.userId, {
      bookingId: booking.bookingId,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
    });
    void this.notificationService.notifyBooking(
      booking.user.userId,
      NotificationType.BOOKING_CANCELLED,
      {
        bookingId: booking.bookingId,
        roomTypeName: booking.roomType?.name,
      },
    );

    // Đơn đã có tiền (khách trả trước qua PayOS) mà bị huỷ: hệ thống KHÔNG có luồng hoàn
    // tiền tự động, nên phải báo admin xử lý hoàn tay — không thì tiền của khách bị treo
    // và dễ thành khiếu nại.
    if (booking.paidAmount > 0) {
      const who =
        booking.user?.userId === requester.userId ? 'Khách' : 'Nhân viên';
      // Tính trước mức hoàn thực tế theo chính sách huỷ đơn (KAN-117) để nội dung thông báo
      // khớp với số tiền admin thực sự cần chuyển — KHÔNG dùng thẳng booking.paidAmount nữa,
      // vì huỷ cận giờ chỉ hoàn 1 phần, huỷ sau giờ nhận phòng thì không hoàn gì cả. Bọc
      // .catch() vì đây vẫn là tác vụ PHỤ (thông báo) — booking đã lưu CANCELLED thành công ở
      // trên rồi, lỗi tính toán ở đây (VD DB tạm trục trặc) không được làm hỏng cancel();
      // fallback về đúng hành vi cũ (coi như hoàn 100% paidAmount) nếu tính lỗi.
      const preview = await this.refundRequestService
        .computeRefundPreview(booking)
        .catch(() => ({
          hoursUntilCheckIn: Number.POSITIVE_INFINITY,
          refundPercent: 100,
          refundAmount: booking.paidAmount,
          freeCancellationHours: 0,
        }));
      const isNoRefund = preview.hoursUntilCheckIn <= 0;
      void this.notificationService.notifyAdmins(
        NotificationType.ADMIN_PAID_BOOKING_CANCELLED,
        isNoRefund
          ? 'Đơn đã thanh toán bị huỷ sau giờ nhận phòng — không cần hoàn tiền'
          : `Đơn đã thanh toán bị huỷ — cần hoàn ${this.formatVnd(preview.refundAmount)}`,
        `${who} đã huỷ đơn của ${booking.guestInfo?.fullName ?? 'khách'} (${booking.roomType?.name ?? 'phòng'}, nhận phòng ${booking.checkInDate}). Lý do: ${dto.reason}. Khách đã trả ${this.formatVnd(booking.paidAmount)}, ` +
          (isNoRefund
            ? 'huỷ sau giờ nhận phòng nên theo chính sách KHÔNG cần hoàn tiền.'
            : `cần hoàn tiền thủ công ${this.formatVnd(preview.refundAmount)}${preview.refundPercent < 100 ? ` (${preview.refundPercent}% theo chính sách huỷ đơn)` : ''}.`),
        booking.bookingId,
      );
      // Ghi nhận thành 1 yêu cầu hoàn tiền có cấu trúc (KAN-114) — bổ sung CHO notification
      // ở trên (không thay thế): notification là cảnh báo tức thời, RefundRequest là bản
      // ghi để admin theo dõi/xử lý qua trang /admin/refund-requests. Không throw ra ngoài
      // nếu lỗi — xem RefundRequestService.createForCancelledBooking().
      void this.refundRequestService.createForCancelledBooking(
        booking,
        dto.reason,
      );
    }

    return { message: 'Đã huỷ đơn đặt phòng' };
  }

  // Dùng chung bởi webhook PayOS và endpoint đồng bộ trạng thái thủ công
  // (localhost không nhận được webhook thật từ PayOS nên PaymentService gọi
  // trực tiếp payos.paymentRequests.get() rồi gọi lại hàm này để cập nhật).
  async markPaidByOrderCode(
    orderCode: number,
    payerBankInfo: Record<string, string> | null = null,
  ): Promise<Booking | null> {
    const booking = await this.bookingRepo.findOne({
      where: { payosOrderCode: String(orderCode) },
    });
    if (!booking) return null;
    if (booking.paymentStatus === PaymentStatus.PAID) return booking;

    const totalAmount = this.toDetailResponse(booking).totalAmount;
    const collected = totalAmount - booking.paidAmount;
    booking.paymentStatus = PaymentStatus.PAID;
    booking.paidAmount = totalAmount;
    if (booking.status === BookingStatus.PENDING) {
      booking.status = BookingStatus.CONFIRMED;
    }
    // Lưu đơn + ghi sổ thu tiền trong 1 transaction: webhook PayOS gọi hàm này có thể
    // trùng lúc với lượt đồng bộ thủ công (PaymentService) cho CÙNG orderCode — tách rời
    // 2 lệnh có thể để đơn đã PAID nhưng thiếu dòng giao dịch tương ứng nếu crash giữa chừng.
    const saved = await this.bookingRepo.manager.transaction(
      async (manager) => {
        const bookingRepo = manager.getRepository(Booking);
        const savedBooking = await bookingRepo.save(booking);
        // Khách tự chuyển khoản qua PayOS — không có nhân viên cầm tiền.
        await this.paymentTransactionService.record(
          {
            bookingId: savedBooking.bookingId,
            amount: collected,
            method: PaymentMethod.PAYOS,
            collectedByUserId: null,
            payerBankInfo,
          },
          manager,
        );
        return savedBooking;
      },
    );
    this.realtimeGateway.emitBookingPaid({
      bookingId: saved.bookingId,
      guestName: saved.guestInfo?.fullName,
    });
    this.realtimeGateway.emitBookingUpdatedForCustomer(saved.user.userId, {
      bookingId: saved.bookingId,
      status: saved.status,
      paymentStatus: saved.paymentStatus,
    });
    void this.notificationService.notifyBooking(
      saved.user.userId,
      NotificationType.PAYMENT_SUCCESS,
      {
        bookingId: saved.bookingId,
        roomTypeName: saved.roomType?.name,
      },
    );
    return saved;
  }

  // Gọi khi PayOS báo giao dịch đã kết thúc mà không thành công (CANCELLED/EXPIRED/FAILED)
  // — không đổi BookingStatus (đơn vẫn giữ chỗ PENDING), chỉ đánh dấu để FE hiển thị
  // "thanh toán thất bại" và cho phép tạo lại link thanh toán mới cho cùng booking.
  async markFailedByOrderCode(orderCode: number): Promise<Booking | null> {
    const booking = await this.bookingRepo.findOne({
      where: { payosOrderCode: String(orderCode) },
    });
    if (!booking) return null;
    if (
      booking.paymentStatus === PaymentStatus.PAID ||
      booking.paymentStatus === PaymentStatus.FAILED
    )
      return booking;

    booking.paymentStatus = PaymentStatus.FAILED;
    const saved = await this.bookingRepo.save(booking);
    this.realtimeGateway.emitBookingUpdatedForCustomer(saved.user.userId, {
      bookingId: saved.bookingId,
      status: saved.status,
      paymentStatus: saved.paymentStatus,
    });
    void this.notificationService.notifyBooking(
      saved.user.userId,
      NotificationType.PAYMENT_FAILED,
      {
        bookingId: saved.bookingId,
        roomTypeName: saved.roomType?.name,
      },
    );
    return saved;
  }

  // Các đơn có phát sinh lưu trú thật (đã/đang ở) và có đêm nghỉ giao với khoảng
  // [from, to] — nguồn dữ liệu thô cho module Revenue tự phân bổ doanh thu theo
  // đêm. Trả về entity kèm quan hệ, module Revenue không đụng repository Booking.
  findStaysOverlapping(from: string, to: string): Promise<Booking[]> {
    return (
      this.bookingRepo
        .createQueryBuilder('booking')
        .leftJoinAndSelect('booking.roomType', 'roomType')
        .leftJoinAndSelect('booking.staff', 'staff')
        .leftJoinAndSelect('booking.serviceItems', 'serviceItems')
        .where('booking.status IN (:...statuses)', {
          statuses: [BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT],
        })
        // Giao nhau giữa [checkInDate, checkOutDate) và [from, to]
        .andWhere('booking.checkInDate <= :to', { to })
        .andWhere('booking.checkOutDate > :from', { from })
        .orderBy('booking.checkInDate', 'ASC')
        .getMany()
    );
  }

  // Số lượng booking gom theo trạng thái — phục vụ DashboardService (thống kê
  // tổng quan) mà không để module Dashboard truy cập thẳng repository Booking.
  countGroupedByStatus(): Promise<Array<{ group: string; count: string }>> {
    return this.bookingRepo
      .createQueryBuilder('booking')
      .select('booking.status', 'group')
      .addSelect('COUNT(*)', 'count')
      .groupBy('booking.status')
      .getRawMany<{ group: string; count: string }>();
  }

  private assertCanView(booking: Booking, requester: Requester): void {
    const isOwner = booking.user.userId === requester.userId;
    const role = requester.role as UserRole;
    const isStaffOrAdmin = role === UserRole.STAFF || role === UserRole.ADMIN;
    if (!isOwner && !isStaffOrAdmin) {
      throw new ForbiddenException(
        'Bạn không có quyền thao tác trên đơn đặt phòng này',
      );
    }
  }

  private toDetailResponse(booking: Booking) {
    const serviceAmount = booking.serviceItems.reduce(
      (sum, item) => sum + item.unitPrice * item.quantity,
      0,
    );
    // Thuế GTGT 8% tính trên tiền phòng (gồm phụ thu trả muộn) sau khuyến mãi,
    // không áp dụng cho dịch vụ đi kèm.
    const netRoomAmount =
      booking.roomAmount + booking.lateCheckoutFee - booking.discountAmount;
    const vatAmount = Math.round(netRoomAmount * VAT_RATE);
    const totalAmount = netRoomAmount + serviceAmount + vatAmount;
    const dueAmount = Math.max(0, totalAmount - booking.paidAmount);
    return {
      ...booking,
      serviceAmount,
      vatAmount,
      totalAmount,
      dueAmount,
    };
  }

  // Tính phụ thu trả phòng muộn: mốc chuẩn là 12h trưa ngày check-out, quá giờ đó
  // mỗi 24h tính thêm 1 đêm theo đơn giá loại phòng.
  private computeLateCheckout(booking: Booking): {
    isLate: boolean;
    deadline: string;
    nights: number;
    fee: number;
  } {
    // Xây mốc bằng Date.UTC() (giờ tuyệt đối) thay vì new Date(...).setHours() (giờ địa
    // phương của server) — server chạy ở UTC (phổ biến khi deploy cloud) sẽ tính sai lệch
    // 7 tiếng nếu dùng giờ địa phương thay vì quy đổi rõ ràng sang giờ Việt Nam.
    const [year, month, day] = booking.checkOutDate.split('-').map(Number);
    const deadline = new Date(
      Date.UTC(
        year,
        month - 1,
        day,
        CHECKOUT_DEADLINE_HOUR - VIETNAM_UTC_OFFSET_HOURS,
      ),
    );
    const now = new Date();
    if (now <= deadline) {
      return {
        isLate: false,
        deadline: deadline.toISOString(),
        nights: 0,
        fee: 0,
      };
    }
    const nights = Math.ceil(
      (now.getTime() - deadline.getTime()) / (24 * 60 * 60 * 1000),
    );
    return {
      isLate: true,
      deadline: deadline.toISOString(),
      nights,
      fee: nights * booking.roomType.basePrice,
    };
  }

  // Xem trước hoá đơn trả phòng (chưa ghi vào DB) để lễ tân đối chiếu trước khi
  // bấm hoàn tất: gồm phụ thu trả muộn hiện tại + các dịch vụ đã ghi nhận.
  async getCheckoutPreview(bookingId: string) {
    const booking = await this.findByIdRaw(bookingId);
    if (booking.status !== BookingStatus.CHECKED_IN) {
      throw new BadRequestException('Đơn không ở trạng thái đang lưu trú');
    }
    const late = this.computeLateCheckout(booking);

    const serviceAmount = booking.serviceItems.reduce(
      (sum, item) => sum + item.unitPrice * item.quantity,
      0,
    );
    const netRoomAmount =
      booking.roomAmount + late.fee - booking.discountAmount;
    const vatAmount = Math.round(netRoomAmount * VAT_RATE);
    const totalAmount = netRoomAmount + serviceAmount + vatAmount;

    return {
      booking: this.toDetailResponse(booking),
      lateCheckout: late,
      invoice: {
        roomAmount: booking.roomAmount,
        lateCheckoutFee: late.fee,
        discountAmount: booking.discountAmount,
        serviceAmount,
        vatAmount,
        totalAmount,
        paidAmount: booking.paidAmount,
        dueAmount: Math.max(0, totalAmount - booking.paidAmount),
      },
    };
  }

  // Xem trước mức hoàn tiền nếu huỷ NGAY LÚC NÀY, theo đúng chính sách tính ở
  // RefundRequestService.computeRefundPreview() (KAN-117) — KHÔNG huỷ đơn, KHÔNG tạo
  // RefundRequest, chỉ để khách/nhân viên biết trước khi xác nhận huỷ.
  async getCancellationPreview(bookingId: string, requester: Requester) {
    const booking = await this.findByIdRaw(bookingId);
    this.assertCanView(booking, requester);
    return this.refundRequestService.computeRefundPreview(booking);
  }

  private async findByIdRaw(bookingId: string): Promise<Booking> {
    const booking = await this.bookingRepo.findOne({ where: { bookingId } });
    if (!booking) {
      throw new NotFoundException('Không tìm thấy đơn đặt phòng');
    }
    return booking;
  }

  private baseQuery() {
    return this.bookingRepo
      .createQueryBuilder('booking')
      .leftJoinAndSelect('booking.user', 'user')
      .leftJoinAndSelect('booking.roomType', 'roomType')
      .leftJoinAndSelect('booking.room', 'room')
      .leftJoinAndSelect('booking.promotion', 'promotion')
      .leftJoinAndSelect('booking.serviceItems', 'serviceItems')
      .leftJoinAndSelect('serviceItems.service', 'service');
  }

  // Dùng cho danh sách có phân trang: KHÔNG join serviceItems (quan hệ 1-nhiều). Join
  // thẳng 1-nhiều rồi skip/take là lỗi kinh điển của TypeORM — mỗi service item nhân
  // thêm 1 dòng SQL trước khi LIMIT/OFFSET được áp, làm sai cả tổng số lẫn danh sách trả
  // về (đơn có dịch vụ có thể bị thiếu/lặp giữa các trang). Chỉ lọc + phân trang theo
  // bookingId ở đây, paginate() bên dưới sẽ fetch lại đầy đủ quan hệ theo đúng ID đó.
  private filterQuery() {
    return this.bookingRepo
      .createQueryBuilder('booking')
      .leftJoin('booking.user', 'user')
      .leftJoin('booking.roomType', 'roomType')
      .leftJoin('booking.room', 'room');
  }

  private async paginate(
    qb: SelectQueryBuilder<Booking>,
    page: number,
    limit: number,
  ) {
    const total = await qb.clone().getCount();
    if (total === 0) {
      return { data: [], total: 0 };
    }

    // Lưu ý: .skip()/.take() chỉ được TypeORM dịch đúng ra LIMIT/OFFSET khi dùng chung
    // với getMany() — với getRawMany() phải gọi thẳng .limit()/.offset(), nếu không
    // TypeORM âm thầm bỏ qua giới hạn và trả về toàn bộ kết quả (đã kiểm chứng bằng
    // cách in getSql() ra so sánh 2 cách viết).
    const idRows = await qb
      .clone()
      .select('booking.bookingId', 'bookingId')
      .orderBy('booking.createdAt', 'DESC')
      .limit(limit)
      .offset((page - 1) * limit)
      .getRawMany<{ bookingId: string }>();
    const ids = idRows.map((row) => row.bookingId);
    if (ids.length === 0) {
      return { data: [], total };
    }

    const rows = await this.baseQuery()
      .where('booking.bookingId IN (:...ids)', { ids })
      .getMany();
    // IN (...) không giữ thứ tự đã phân trang — sắp lại theo đúng thứ tự ID ở trên.
    const order = new Map(ids.map((id, index) => [id, index]));
    rows.sort((a, b) => order.get(a.bookingId)! - order.get(b.bookingId)!);

    return { data: rows.map((b) => this.toDetailResponse(b)), total };
  }

  // Điều kiện "booking đang giữ chỗ và có đêm nghỉ giao với [checkIn, checkOut)" — dùng
  // chung cho cả đếm 1 loại phòng lẫn đếm gộp nhiều loại phòng để 2 nơi không lệch nhau.
  private overlappingBookingsQuery(checkIn: string, checkOut: string) {
    return this.bookingRepo
      .createQueryBuilder('booking')
      .innerJoin('booking.roomType', 'roomType')
      .where('booking.status IN (:...statuses)', {
        statuses: [
          BookingStatus.PENDING,
          BookingStatus.CONFIRMED,
          BookingStatus.CHECKED_IN,
        ],
      })
      .andWhere('booking.checkInDate < :checkOut', { checkOut })
      .andWhere('booking.checkOutDate > :checkIn', { checkIn });
  }

  // Số đơn đang giữ chỗ đã gắn đúng phòng này và có đêm giao với [checkIn, checkOut).
  private countRoomOverlaps(
    roomId: string,
    checkIn: string,
    checkOut: string,
    excludeBookingId?: string,
  ): Promise<number> {
    const qb = this.overlappingBookingsQuery(checkIn, checkOut)
      .innerJoin('booking.room', 'bookedRoom')
      .andWhere('bookedRoom.roomId = :roomId', { roomId });
    if (excludeBookingId) {
      qb.andWhere('booking.bookingId != :excludeBookingId', {
        excludeBookingId,
      });
    }
    return qb.getCount();
  }

  private async countOverlappingBookings(
    roomTypeId: string,
    checkIn: string,
    checkOut: string,
  ): Promise<number> {
    return this.overlappingBookingsQuery(checkIn, checkOut)
      .andWhere('roomType.roomTypeId = :roomTypeId', { roomTypeId })
      .getCount();
  }

  // Cùng ý nghĩa với countOverlappingBookings nhưng cho nhiều loại phòng trong 1 query
  // (GROUP BY) — loại phòng không có booking trùng ngày sẽ không xuất hiện trong Map.
  private async countOverlappingBookingsByRoomType(
    roomTypeIds: string[],
    checkIn: string,
    checkOut: string,
  ): Promise<Map<string, number>> {
    const rows = await this.overlappingBookingsQuery(checkIn, checkOut)
      .andWhere('roomType.roomTypeId IN (:...roomTypeIds)', { roomTypeIds })
      .select('roomType.roomTypeId', 'roomTypeId')
      .addSelect('COUNT(*)', 'count')
      .groupBy('roomType.roomTypeId')
      .getRawMany<{ roomTypeId: string; count: string }>();
    return new Map(rows.map((row) => [row.roomTypeId, Number(row.count)]));
  }

  // Tổng số phòng BÁN ĐƯỢC của từng loại phòng (bỏ phòng MAINTENANCE — phòng đang sửa
  // không nhận khách). Mọi chỗ đếm "còn bao nhiêu phòng" (tạo đơn, AI, tìm phòng, sơ
  // đồ phòng) đều phải đi qua hàm này để các con số không lệch nhau.
  private async countRoomsByRoomType(
    roomTypeIds: string[],
  ): Promise<Map<string, number>> {
    const rows = await this.roomRepo
      .createQueryBuilder('room')
      .innerJoin('room.roomType', 'roomType')
      .where('roomType.roomTypeId IN (:...roomTypeIds)', { roomTypeIds })
      .andWhere('room.status != :maintenance', {
        maintenance: RoomStatus.MAINTENANCE,
      })
      .select('roomType.roomTypeId', 'roomTypeId')
      .addSelect('COUNT(*)', 'count')
      .groupBy('roomType.roomTypeId')
      .getRawMany<{ roomTypeId: string; count: string }>();
    return new Map(rows.map((row) => [row.roomTypeId, Number(row.count)]));
  }

  private async countRoomsOfType(roomTypeId: string): Promise<number> {
    return (await this.countRoomsByRoomType([roomTypeId])).get(roomTypeId) ?? 0;
  }

  // Chỉ gọi từ create() — đơn khách tự đặt (web, app, trợ lý AI). Báo cho nhân viên lễ
  // tân (người xác nhận đơn) VÀ admin đang hoạt động (theo dõi hoạt động khách sạn). Đơn
  // walk-in do chính lễ tân tạo nên không báo (không gọi hàm này). Bỏ qua người vừa đặt
  // khỏi danh sách nhận nếu họ cũng là nhân viên/admin (tự đặt phòng cho mình thì không
  // cần tự báo cho mình). Lỗi ở mỗi nhánh (nhân viên/admin) được bắt riêng — lỗi 1 nhánh
  // không chặn nhánh còn lại, và không nhánh nào được làm hỏng việc đặt phòng vì đơn đã
  // tạo xong rồi.
  private async notifyStaffOfNewBooking(
    bookerUserId: string,
    booking: {
      bookingId: string;
      guestName?: string | null;
      roomTypeName?: string | null;
      checkIn: string;
      checkOut: string;
    },
  ): Promise<void> {
    try {
      const staffIds = (await this.userService.findActiveStaffIds()).filter(
        (id) => id !== bookerUserId,
      );
      await this.notificationService.notifyStaffNewBooking(staffIds, booking);
    } catch (error) {
      this.logger.warn(
        `Không báo được đơn mới ${booking.bookingId} cho nhân viên: ${(error as Error).message}`,
      );
    }
    try {
      await this.notificationService.notifyAdminNewBooking(
        booking,
        bookerUserId,
      );
    } catch (error) {
      this.logger.warn(
        `Không báo được đơn mới ${booking.bookingId} cho admin: ${(error as Error).message}`,
      );
    }
  }

  // "1234567" -> "1.234.567đ" cho nội dung thông báo.
  private formatVnd(amount: number): string {
    return `${String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`;
  }

  private getStayDates(checkIn: string, checkOut: string): string[] {
    const dates: string[] = [];
    const cursor = new Date(checkIn);
    const end = new Date(checkOut);
    while (cursor < end) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setDate(cursor.getDate() + 1);
    }
    return dates;
  }

  // Redis Distributed Lock (SETNX theo roomTypeId+ngày) — chống nhiều request
  // cùng đặt trùng loại phòng/ngày khi có nhiều khách thao tác đồng thời
  private async acquireLocks(
    scope: string,
    dates: string[],
  ): Promise<string[]> {
    const acquired: string[] = [];
    for (const date of dates) {
      const key = `lock:booking:${scope}:${date}`;
      const result = await this.redisClient.set(
        key,
        '1',
        'PX',
        LOCK_TTL_MS,
        'NX',
      );
      if (result === null) {
        await this.releaseLocks(acquired);
        throw new ConflictException(
          'Loại phòng đang được xử lý bởi một yêu cầu đặt khác, vui lòng thử lại',
        );
      }
      acquired.push(key);
    }
    return acquired;
  }

  private async releaseLocks(keys: string[]): Promise<void> {
    if (keys.length > 0) {
      await this.redisClient.del(...keys);
    }
  }
}
