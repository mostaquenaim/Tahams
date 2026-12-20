/* eslint-disable prettier/prettier */
import { ProductListFilter } from 'src/Global/product-list-filter';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, ILike, In, IsNull, Like } from 'typeorm';
import { AdminForm } from '../DTOs/adminform.dto';
import {
  Brackets,
  Repository,
  FindManyOptions,
  SelectQueryBuilder,
} from 'typeorm';
import { AdminEntity } from '../Entities/admin.entity';
import { UserEntity } from 'src/Global/Entities/user.entity';
import { ProductEntity } from 'src/Global/Entities/product.entity';
import { BannerEntity } from 'src/Global/Entities/banner.entity';
import * as bcrypt from 'bcrypt';
import { MailerService } from '@nestjs-modules/mailer/dist';
import { CategoryEntity } from 'src/Global/Entities/category.entity';
import { SizeEntity } from 'src/Global/Entities/size.entity';
import { SubCategoryEntity } from 'src/Global/Entities/subCategory.entity';
import { CouponEntity } from 'src/Global/Entities/coupon.entity';
import { ColorEntity } from 'src/Global/Entities/colors.entity';
import { ProductPictureEntity } from 'src/Global/Entities/product-pictures.entity';
import { WishEntity } from 'src/Global/Entities/wish.entity';
import { CartsEntity } from 'src/Global/Entities/cart.entity';
import { BuyingHistoryEntity } from 'src/Global/Entities/buyingHistory.entity';
import { DeliveryStatusEntity } from 'src/Global/Entities/deliveryStatus.entity';
import { PaymentMethodEntity } from 'src/Global/Entities/paymentMethod.entity';
import { v4 as uuidv4 } from 'uuid';
import { SubSubCategoryEntity } from 'src/Global/Entities/subSubCategory.entity';
import { ColorSizeEntity } from 'src/Global/Entities/color-size-combined.entity';
import { PaymentInfo } from 'src/Global/Entities/paymentInfo.entity';
import { MoreThan } from 'typeorm';
import { FabricEntity } from 'src/Global/Entities/fabrics.entity';
import { ProductSizeCategoryEntity } from 'src/Global/Entities/productSizeCategory.entity';
import { OtpEntity } from 'src/Global/Entities/otp.entity';
import { verifyFirebaseIdToken } from '../Services/firebase-admin.config';
import { ViewProductEntity } from 'src/Global/Entities/viewProduct.entity';
import { ReturnEntity } from 'src/Global/Entities/return.entity';
import { GenderEntity } from 'src/Global/Entities/gender.entity';
import { MessageEntity } from 'src/Global/Entities/messages.entity';
import { UnreadMessageEntity } from 'src/Global/Entities/unreadMessage.entity';
import { NewArrivalEntity } from 'src/Global/Entities/new-arrival.entity';
import { HomeSectionEntity } from 'src/Global/Entities/home-section.entity';
import { JwtService } from '@nestjs/jwt';
import { BlacklistToken } from 'src/Global/Entities/blacklist-token.entity';
import { RoleEntity } from 'src/Global/Entities/roles.entity';
import * as sharp from 'sharp';
import * as path from 'path';
import * as fs from 'fs';
import { promisify } from 'util';
import { CustomizationRequestEntity } from 'src/Global/Entities/customization-request.entity';
import { CustomImgElement } from 'src/Global/Entities/custom-img-element';
import { CustomTextElement } from 'src/Global/Entities/custom-text-element';
import axios from 'axios';
import { CourierInfo } from 'src/Global/Entities/courier-info.entity';
import { ActivityEntity } from 'src/Global/Entities/activity.entity';
import { CustomerActivityEntity } from 'src/Global/Entities/customer-activity.entity';
import { expectedDeliveryFee } from '../delivery-fees';
import {
  cameBackInStock,
  cartLimitMessage,
  inStockAfterEdit,
  isValidLineQuantity,
  lineLabel,
  linesPerProduct,
  MAX_LINE_QUANTITY,
  tooManyMessage,
  uniqueSortedIds,
  unitsToPutBack,
  noLongerAvailableMessage,
  normalizeSizeName,
  notEnoughStockMessage,
  totalPerStockRow,
} from '../stock';
import {
  PAY_LATER_METHODS,
  PayLaterKind,
  isPayLaterMethod,
} from '../payment-methods/payment-method-rules';
import {
  hasShipped,
  lineTotalFor,
  LinePricing,
  snapshotForOldLine,
  chargedUnitPriceOf,
} from '../order-totals';
import {
  bestDiscount,
  DiscountInputError,
  parseDiscountInput,
} from 'src/Pricing/discounts';
import { BUILT_IN_ROLES } from 'src/Rbac/permissions';
import { RbacService } from 'src/Rbac/rbac.service';
import {
  updateReturning,
  VariantStockService,
} from 'src/Variants/variant-stock.service';
import {
  basePriceOf,
  parseCatsInfo,
  planVariantChanges,
  stockFromLegacyForm,
  toStock,
  WantedVariant,
} from 'src/Variants/variant-stock.plan';
import {
  FormError,
  parseVariantForm,
  sizeIdsOf,
  VariantForm,
} from 'src/Variants/product-form';
import { refreshProductSummaries } from 'src/Variants/product-summary';
import { parseDisplayPriority } from '../display-priority';
import { parseAgeBadge } from '../age-badge/age-badge';

const unlinkAsync = promisify(fs.unlink);

// relations loaded for cart listings (customer's own cart and the admin
// all-carts page share the same shape)
const CART_LIST_RELATIONS = [
  'product',
  // the colour + size bought: its priceOverride is the line's base price
  // (the cart page must show what checkout will charge)
  'variant',
  'coupon',
  'customer',
  'category',
  'category.category',
  'category.category.category',
];

@Injectable()
export class AdminService implements OnModuleInit {
  private baseUrl = process.env.PATHAO_BASE_URL;
  private clientId = process.env.PATHAO_CLIENT_ID;
  private clientSecret = process.env.PATHAO_CLIENT_SECRET;
  private username = process.env.PATHAO_USERNAME;
  private password = process.env.PATHAO_PASSWORD;
  private accessToken: string;
  private tokenExpiry: number; // store expiry timestamp
  private tokenFetchPromise: Promise<string> | null = null; // dedupe concurrent token fetches

  // In-memory courier status cache, keyed by trackingToken. Avoids hammering
  // the Pathao API on every order-list page load — statuses that have
  // reached a terminal state never change again, so those are cached
  // indefinitely; everything else is refreshed after COURIER_CACHE_TTL_MS.
  private courierInfoCache = new Map<
    string,
    { data: any; fetchedAt: number; terminal: boolean }
  >();
  private readonly COURIER_CACHE_TTL_MS = 3 * 60 * 1000;
  // Covers slugs from both sources: the live "/orders/{id}/info" API
  // (order_status_slug — exact values unconfirmed, kept from the original
  // code) and the webhook's `event` field, humanized by
  // humanizeCourierEvent() below (e.g. "order.delivered" -> "delivered").
  private readonly TERMINAL_COURIER_STATUSES = new Set([
    'delivered',
    'cancelled',
    'pickup_cancelled',
    'returned',
    'returned_to_merchant',
    'paid_return',
  ]);

  constructor(
    private jwtService: JwtService,
    private mailerService: MailerService,

    @InjectRepository(AdminEntity)
    private adminRepo: Repository<AdminEntity>,

    @InjectRepository(UserEntity)
    private userRepo: Repository<UserEntity>,

    @InjectRepository(ActivityEntity)
    private activityRepo: Repository<ActivityEntity>,

    @InjectRepository(ProductEntity)
    private productRepo: Repository<ProductEntity>,

    @InjectRepository(ProductSizeCategoryEntity)
    private productSizeCategoryRepo: Repository<ProductSizeCategoryEntity>,

    @InjectRepository(ProductPictureEntity)
    private productPicRepo: Repository<ProductPictureEntity>,

    @InjectRepository(BannerEntity)
    private bannerRepo: Repository<BannerEntity>,

    @InjectRepository(PaymentInfo)
    private paymentInfoRepo: Repository<PaymentInfo>,

    @InjectRepository(CategoryEntity)
    private categoryRepo: Repository<CategoryEntity>,

    @InjectRepository(CouponEntity)
    private couponRepo: Repository<CouponEntity>,

    @InjectRepository(CourierInfo)
    private courierRepo: Repository<CourierInfo>,

    @InjectRepository(CustomizationRequestEntity)
    private customReqRepo: Repository<CustomizationRequestEntity>,

    @InjectRepository(CustomerActivityEntity)
    private customerActivityRepo: Repository<CustomerActivityEntity>,

    @InjectRepository(CustomImgElement)
    private customImgRepo: Repository<CustomImgElement>,

    @InjectRepository(CustomTextElement)
    private customTextRepo: Repository<CustomTextElement>,

    @InjectRepository(ColorEntity)
    private colorRepo: Repository<ColorEntity>,

    @InjectRepository(MessageEntity)
    private messageRepo: Repository<MessageEntity>,

    @InjectRepository(OtpEntity)
    private otpRepository: Repository<OtpEntity>,

    @InjectRepository(RoleEntity)
    private roleRepo: Repository<RoleEntity>,

    @InjectRepository(SubCategoryEntity)
    private subCategoryRepo: Repository<SubCategoryEntity>,

    @InjectRepository(SubSubCategoryEntity)
    private subSubCategoryRepo: Repository<SubSubCategoryEntity>,

    @InjectRepository(SizeEntity)
    private sizeRepo: Repository<SizeEntity>,

    @InjectRepository(ReturnEntity)
    private returnRepo: Repository<ReturnEntity>,

    @InjectRepository(UnreadMessageEntity)
    private unreadRepo: Repository<UnreadMessageEntity>,

    @InjectRepository(NewArrivalEntity)
    private newArrivalRepo: Repository<NewArrivalEntity>,
    @InjectRepository(HomeSectionEntity)
    private homeSectionRepo: Repository<HomeSectionEntity>,

    @InjectRepository(ViewProductEntity)
    private viewRepo: Repository<ViewProductEntity>,

    @InjectRepository(WishEntity)
    private wishRepo: Repository<WishEntity>,

    @InjectRepository(CartsEntity)
    private cartRepo: Repository<CartsEntity>,

    @InjectRepository(BuyingHistoryEntity)
    private buyingHistoryRepo: Repository<BuyingHistoryEntity>,

    @InjectRepository(DeliveryStatusEntity)
    private deliveryStatusRepo: Repository<DeliveryStatusEntity>,

    @InjectRepository(PaymentMethodEntity)
    private paymentMethodRepo: Repository<PaymentMethodEntity>,

    @InjectRepository(FabricEntity)
    private fabricRepo: Repository<FabricEntity>,

    @InjectRepository(GenderEntity)
    private genderRepo: Repository<GenderEntity>,

    @InjectRepository(ColorSizeEntity)
    private colorSizeRepo: Repository<ColorSizeEntity>,

    @InjectRepository(BlacklistToken)
    private blackListRepo: Repository<BlacklistToken>,
    private readonly rbac: RbacService,
    // Product variants phase 2: stock lives on product_variant (colour x
    // size), shared by every type; see docs/PRODUCT_VARIANTS.md.
    private readonly variantStock: VariantStockService,
  ) {}

  // The user object returned by every login endpoint (and stored by the
  // frontend as localStorage.userInfo). Never includes the password hash or
  // internal token version. `isStaff` tells the login page to open the admin
  // panel for ANY active staff member, not only legacy role === 'admin'
  // (Owner) accounts - `role` itself is unchanged for existing callers.
  private async toSessionUser(user: UserEntity) {
    const { password, tokenVersion, ...rest } = user as any;
    const access = await this.rbac.getStaffAccess(user.id);
    return { ...rest, isStaff: !!access };
  }

  async addBanner(myDto) {
    return this.bannerRepo.save(myDto);
  }

  // add payment info
  async addPaymentInfo(myDto) {

    // Get the buying history associated with the token and customer
    const cart = await this.getBuyingHistoryByToken(
      myDto.history,
      myDto.customer,
    );
    if (!cart?.length) {
      throw new NotFoundException('Order not found.');
    }
    const history = cart[0].history;

    // multipart form fields arrive as strings
    const methodId = Number(myDto.paymentMethod);
    const paymentMethod = Number.isInteger(methodId) && methodId > 0
      ? await this.getPaymentMethodById(methodId)
      : null;

    if (!paymentMethod) {
      throw new BadRequestException('Unknown payment method.');
    }

    // Mark the payment as done unless it's 'Cash on Delivery' or 'Pick-Up Point'
    if (this.isPayLaterMethod(paymentMethod)) {
      history.paymentMethod = paymentMethod;
      history.PaymentDetails = paymentMethod.name;
    } else {
      // Only methods the storefront offers for paying online - never one
      // an admin has switched off (it may be an old account number).
      if (!paymentMethod.isActive || !paymentMethod.payOnline) {
        throw new BadRequestException(
          'This payment method is not available. Please choose another one.',
        );
      }
      history.paymentMethod = paymentMethod;
      history.PaymentDone = true;
      history.screenshot = myDto.screenshot;
      history.PaymentDetails = `
      Payment by: ${paymentMethod.name} \n
      Account number: ${myDto.accountNumber}
      `;
    }

    // Save the updated history back to the database
    await this.buyingHistoryRepo.save(history);
  }

  // add courier info
  async addCourierInfo(token, myDto) {

    // Get the buying history associated with the token
    const cart = await this.cartRepo.find({
      where: {
        history: { trackingToken: token },
      },
      relations: ['history'],
    });

    // if cart not found
    if (!cart || cart.length === 0) {
      throw new Error('No cart found for this token');
    }

    // if cart found
    const history = cart[0].history;

    // Prepare courier data
    const courierData = this.courierRepo.create({
      consignment_id: myDto.consignment_id,
      merchant_order_id: myDto.merchant_order_id,
      order_status: myDto.order_status,
      delivery_fee: myDto.delivery_fee,
      courier_name: myDto.courier_name,
      tracking_number: myDto.tracking_number,
      recipient_name: myDto.recipient_name,
      recipient_phone: myDto.recipient_phone,
      delivery_address: myDto.delivery_address,
    });

    // Save the courier info to database
    const savedCourier = await this.courierRepo.save(courierData);

    // Optionally, update the buying history status if needed
    history.courierInfo = savedCourier;
    await this.buyingHistoryRepo.save(history);

    // const cInfo = await this.getCourierInfo(token);

    return savedCourier;
  }

  // get courier info
  async getCourierInfo(tt: string) {
    const token = await this.getPathaoAccessToken();

    const courierInfo = await this.courierRepo.findOne({
      where: {
        tracking_number: tt,
      },
    });

    if (!courierInfo) return false;

    try {
      const res = await axios.get(
        `${this.baseUrl}/aladdin/api/v1/orders/${courierInfo.consignment_id}/info`,
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
      );


      return res.data;
    } catch (err) {
      console.error(
        'Fetch Order Info Error:',
        err.response?.data || err.message,
      );
      throw err;
    }
  }

  // get courier info, but served from the in-memory cache when possible
  // instead of hitting the live Pathao API on every call.
  private async getCachedCourierInfo(trackingToken: string) {
    const cached = this.courierInfoCache.get(trackingToken);
    const now = Date.now();

    if (
      cached &&
      (cached.terminal || now - cached.fetchedAt < this.COURIER_CACHE_TTL_MS)
    ) {
      return cached.data;
    }

    try {
      const fresh = await this.getCourierInfo(trackingToken);

      if (fresh?.data) {
        const slug = String(
          fresh.data.order_status_slug || fresh.data.order_status || '',
        ).toLowerCase();

        this.courierInfoCache.set(trackingToken, {
          data: fresh,
          fetchedAt: now,
          terminal: this.TERMINAL_COURIER_STATUSES.has(slug),
        });
      }

      return fresh;
    } catch (err) {
      // Live call failed (rate limit, network, etc) — prefer serving a
      // stale-but-known status over showing nothing on the admin page.
      if (cached) return cached.data;
      throw err;
    }
  }

  // Handle a Pathao webhook call. Two kinds of requests arrive on the same
  // callback URL:
  //   1) the one-off "webhook_integration" handshake Pathao sends when the
  //      webhook is (re-)registered from the merchant dashboard — must be
  //      acknowledged with the configured secret echoed back in a header.
  //   2) real delivery status-update events — signed with X-PATHAO-Signature
  //      so we can confirm they actually came from Pathao.
  //
  // On a real event, the fresh status is written into CourierInfo (so it
  // survives a server restart) and pushed straight into the in-memory
  // courier cache, so the order-list/details pages reflect it immediately
  // without needing to call Pathao's live API at all.
  async handlePathaoWebhook(body: any, signature: string) {
    // These are two DIFFERENT secrets:
    //  - HANDSHAKE_SECRET: fixed, shown by Pathao in the dashboard panel —
    //    echoed back as-is to prove we control this URL.
    //  - PATHAO_WEBHOOK_SECRET: chosen by us, typed into the dashboard's
    //    "Secret" field — used to verify X-PATHAO-Signature on real events.
    if (body?.event === 'webhook_integration') {
      return {
        type: 'handshake' as const,
        secret: process.env.PATHAO_WEBHOOK_HANDSHAKE_SECRET,
      };
    }

    const webhookSecret = process.env.PATHAO_WEBHOOK_SECRET;
    if (!webhookSecret || signature !== webhookSecret) {
      console.error('Pathao webhook: rejected, signature mismatch');
      throw new UnauthorizedException('Invalid webhook signature');
    }


    const consignmentId = body?.consignment_id;
    if (!consignmentId) {
      return { type: 'ack' as const, message: 'No consignment_id, ignored' };
    }

    const courierInfo = await this.courierRepo.findOne({
      where: { consignment_id: consignmentId },
    });

    if (!courierInfo) {
      console.warn(
        'Pathao webhook: no matching order for consignment_id',
        consignmentId,
      );
      return { type: 'ack' as const, message: 'Unknown consignment, ignored' };
    }

    // Pathao's webhook payload only carries `event` (e.g. "order.created",
    // "order.pickup_cancelled") — no separate status/status_slug field like
    // the live info API has. Derive both from it.
    const { label, slug } = this.humanizeCourierEvent(body?.event);

    courierInfo.order_status = label;
    await this.courierRepo.save(courierInfo);

    if (courierInfo.tracking_number) {
      this.courierInfoCache.set(courierInfo.tracking_number, {
        data: {
          data: {
            order_status: label,
            order_status_slug: slug,
            consignment_id: consignmentId,
          },
        },
        fetchedAt: Date.now(),
        terminal: this.TERMINAL_COURIER_STATUSES.has(slug),
      });
    }

    return { type: 'ack' as const, message: 'Processed' };
  }

  // "order.pickup_cancelled" -> { label: "Pickup Cancelled", slug: "pickup_cancelled" }
  private humanizeCourierEvent(event: string): { label: string; slug: string } {
    const suffix = String(event || '').split('.').pop() || '';
    const slug = suffix.toLowerCase();
    const label =
      suffix
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ') || 'Unknown';

    return { label, slug };
  }

  // create user
  async createUser(myDto) {
    try {
      // Check if email is already in use
      const existingUser = await this.userRepo.findOne({
        where: { email: myDto.email },
      });
      if (existingUser) {
        return {
          status: HttpStatus.CONFLICT,
          message: 'Email is already in use',
        };
      }

      // Hash the password
      if (myDto.password) {
        const salt = await bcrypt.genSalt();
        const hashedPass = await bcrypt.hash(myDto.password, salt);
        myDto.password = hashedPass;
      }

      // Staff access is only ever granted through the staff-management API
      // (with its escalation checks) - never as a side effect of this
      // generic create, whatever the body contains.
      delete myDto.id;
      delete myDto.staffRoleId;
      delete myDto.staffRole;
      delete myDto.staffActive;
      delete myDto.tokenVersion;

      // Save the new user
      const savedUser = await this.userRepo.save(myDto);

      const jti = uuidv4();
      const payload = {
        email: savedUser.email,
        sub: savedUser.id,
        role: savedUser.role,
        tv: savedUser.tokenVersion ?? 0, // see UserEntity.tokenVersion
        jti,
      };

      const { password, ...userWithoutPassword } = savedUser;

      return {
        status: HttpStatus.CREATED,
        message: 'User created successfully',
        access_token: this.jwtService.sign(payload),
        jti,
        data: userWithoutPassword,
      };
    } catch (error) {
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'An error occurred while creating the user',
        error: error.message,
      };
    }
  }

  // create new role
  // reserved: the built-in staff roles' names and keys (any case)
  private isBuiltInRoleName(name: string): boolean {
    const n = String(name).trim().toLowerCase();
    return BUILT_IN_ROLES.some(
      (r) =>
        r.key === n ||
        r.name.toLowerCase() === n ||
        r.legacyNames.includes(n),
    );
  }

  async createNewRole(myDto: { name: string }) {
    try {
      if (!myDto?.name?.trim() || this.isBuiltInRoleName(myDto.name)) {
        return {
          status: HttpStatus.CONFLICT,
          message: 'That role name is reserved or empty',
        };
      }

      const existing = await this.roleRepo.findOne({
        where: { name: myDto.name.toLowerCase() },
      });
      if (existing) {
        return { status: HttpStatus.CONFLICT, message: 'Role already exists' };
      }

      const newRole = this.roleRepo.create({ name: myDto.name.toLowerCase() });
      await this.roleRepo.save(newRole);

      return {
        status: HttpStatus.CREATED,
        message: 'Role created successfully',
        data: newRole,
      };
    } catch (error) {
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'An error occurred while creating the role',
        error: error.message,
      };
    }
  }

  // create new customer
  // Public self-registration path (via /customer-login) - never trust
  // `role` or any other field from the caller here, only the whitelisted
  // customer-profile fields, or a crafted request could self-promote to
  // admin. The entity's `role` column defaults to 'customer'.
  async createCustomer(myDto) {
    const {
      name,
      email,
      password,
      filename,
      loggedInWith,
      uniqueId,
      mbl_no,
      address,
      city,
      region,
      state,
      postal_code,
      date_of_birth,
      gender,
    } = myDto;

    const salt = await bcrypt.genSalt();
    const hashedPass = await bcrypt.hash(password, salt);

    return this.userRepo.save({
      name,
      email,
      password: hashedPass,
      filename,
      loggedInWith,
      uniqueId,
      mbl_no,
      address,
      city,
      region,
      state,
      postal_code,
      date_of_birth,
      gender,
    });
  }

  // Method to send email
  async sendEmail(myDto) {
    try {
      // Resend (HTTPS) is preferred: hosts like DigitalOcean block outbound
      // SMTP ports (25/465/587), so Gmail SMTP times out in production.
      if (process.env.RESEND_API_KEY) {
        await axios.post(
          'https://api.resend.com/emails',
          {
            from: process.env.EMAIL_FROM,
            to: [myDto.email],
            subject: myDto.subject,
            text: myDto.text,
          },
          {
            headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
            timeout: 15000,
          },
        );
        return;
      }

      await this.mailerService.sendMail({
        to: myDto.email,
        subject: myDto.subject,
        text: myDto.text,
      });
    } catch (error) {
      // Technical detail stays in the server log; customers get plain language
      console.log(error.response?.data ?? error.message);
      if (error.response?.status === 422) {
        throw new BadRequestException(
          'We could not send an email to that address. Please check it and try again.',
        );
      }
      throw new BadRequestException(
        'We could not send the verification email right now. Please try again in a few minutes.',
      );
    }
  }

  async checkEmailAndSendOTP(email: string) {
    const user = await this.getUserByEmail(email);
    if (!user) {
      const result = await this.sendOtp(email);
      return result;
    } else {
      return {
        status: HttpStatus.BAD_REQUEST,
        message: 'This email is already registered. Please log in instead.',
        data: null,
      };
    }
  }

  // send otp
  async sendOtp(email: string) {
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 10); // OTP valid for 10 minutes

    // Save OTP to database
    const otpEntity = this.otpRepository.create({ email, otp });
    await this.otpRepository.save(otpEntity);

    // Send OTP email
    try {
      await this.sendEmail({
        email,
        subject: 'Your OTP Code',
        text: `Your OTP code is ${otp}. It is valid for 10 minutes.`,
      });
    } catch (error) {
      // Don't leave an unusable OTP behind when the email never went out
      await this.otpRepository.delete({ id: otpEntity.id });
      throw error;
    }

    // Only the newest code should work, so a resend invalidates earlier ones
    await this.otpRepository
      .createQueryBuilder()
      .delete()
      .where('email = :email AND id != :id', { email, id: otpEntity.id })
      .execute();

    return { success: true, message: 'OTP sent' };
  }

  // verify otp
  async verifyOtp(email: string, otp: string) {
    const otpData = await this.otpRepository.findOne({
      where: { email },
      order: { createdAt: 'DESC' },
    });

    if (!otpData) {
      throw new BadRequestException(
        'No verification code was found for this email. Please request a new code.',
      );
    }

    const currentTime = new Date();
    const otpCreationTime = new Date(otpData.createdAt);
    const timeDifference =
      (currentTime.getTime() - otpCreationTime.getTime()) / (1000 * 60); // Time difference in minutes

    if (timeDifference > 10) {
      throw new BadRequestException(
        'This code has expired. Please request a new one.',
      );
    }

    if (otpData.otp !== String(otp ?? '').trim()) {
      throw new BadRequestException(
        'The code you entered is incorrect. Please check it and try again.',
      );
    }

    await this.otpRepository.delete({ email });
    return { success: true, message: 'OTP verified successfully' };
  }

  // admin login
  async signIn(myDto) {
    try {
      const myData = await this.userRepo.findOne({
        where: { email: myDto.email },
      });

      if (!myData) {
        return { status: HttpStatus.NOT_FOUND, message: 'User not found' };
      }

      const jti = uuidv4();
      const payload = {
        email: myData.email,
        sub: myData.id,
        role: myData.role,
        tv: myData.tokenVersion ?? 0, // see UserEntity.tokenVersion
        jti,
      };

      // Google-only accounts have no password hash saved - bcrypt.compare
      // throws on a null hash, so skip straight to the Google check below
      // instead of crashing into the generic 500 handler.
      const isPasswordValid =
        !!myData.password &&
        (await bcrypt.compare(myDto.password, myData.password));

      if (isPasswordValid) {
        if (myData.loggedInWith === 'Google') {
          return {
            status: HttpStatus.UNAUTHORIZED,
            error: {
              message: 'You must log in with Google to access this resource.',
            },
          };
        }
        return {
          status: HttpStatus.OK,
          message: 'Login successful',
          access_token: this.jwtService.sign(payload),
          jti,
          data: await this.toSessionUser(myData),
        };
      }

      return { status: HttpStatus.UNAUTHORIZED, message: 'Invalid password' };
    } catch (error) {
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'An error occurred during login',
        error: error.message,
      };
    }
  }

  // Store blacklisted token in the database
  // `exp` is the JWT's own `exp` claim (seconds since epoch), stored as-is.
  // Two bugs used to live here: the entry expired a flat 1h after logout
  // while tokens are signed for 7d (so a logged-out token started working
  // again an hour later), and it was stored in milliseconds, which overflows
  // the column's Postgres `integer` type (~1.8e12 > 2^31) and made the
  // insert fail. Seconds fit until 2038.
  async addToBlacklist(jti: string, exp: number) {
    const token = new BlacklistToken();
    token.jti = jti;
    token.expiry = exp;

    await this.blackListRepo.save(token);
  }

  // Check if token is blacklisted. A row exists only for a logged-out
  // token; it stops mattering once the token itself has expired (the JWT
  // strategy rejects expired tokens anyway).
  async isTokenBlacklisted(jti: string): Promise<boolean> {
    if (!jti) return false;
    const token = await this.blackListRepo.findOne({ where: { jti } });
    return !!token && token.expiry > Math.floor(Date.now() / 1000);
  }

  // Google login - the only legitimate way to authenticate a Google
  // account. Verifies the caller's Firebase ID token server-side and takes
  // the email from the VERIFIED token, never from anything the client
  // claims - a prior version trusted a client-supplied email plus a
  // `loggedInWith` DB flag (settable by anyone via the old public
  // check-email endpoint) or a public GOOGLE_PASS constant baked into the
  // frontend bundle, both of which let anyone sign in as any known email,
  // including admin accounts, with no real credential at all.
  async googleSignIn(authHeader?: string) {
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : null;

    if (!token) {
      return { status: HttpStatus.UNAUTHORIZED, message: 'Missing Google session' };
    }

    let decoded: { email?: string; name?: string; picture?: string; uid: string };
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch (verifyError: any) {
      // Also catches server misconfiguration (e.g. FIREBASE_SERVICE_ACCOUNT
      // not set) - logged here since that's an ops problem, not really the
      // caller's "invalid token" as the response implies.
      console.error('Firebase token verification failed:', verifyError.message);
      return {
        status: HttpStatus.UNAUTHORIZED,
        message: 'Invalid or expired Google session',
      };
    }

    if (!decoded.email) {
      return { status: HttpStatus.UNAUTHORIZED, message: 'Google account has no email' };
    }

    try {
      let myData = await this.userRepo.findOne({ where: { email: decoded.email } });

      if (!myData) {
        try {
          myData = await this.userRepo.save({
            name: decoded.name,
            email: decoded.email,
            filename: decoded.picture,
            loggedInWith: 'Google',
            uniqueId: decoded.uid,
          });
        } catch (saveError) {
          // Two near-simultaneous first-time sign-ins for the same brand-new
          // email (e.g. a double click) race on the unique email constraint -
          // the loser here just re-reads what the winner created instead of
          // failing the request.
          myData = await this.userRepo.findOne({ where: { email: decoded.email } });
          if (!myData) {
            throw saveError;
          }
        }
      } else if (myData.loggedInWith !== 'Google') {
        await this.userRepo.update(myData.id, { loggedInWith: 'Google' });
        myData.loggedInWith = 'Google';
      }

      const jti = uuidv4();
      const payload = {
        email: myData.email,
        sub: myData.id,
        role: myData.role,
        tv: myData.tokenVersion ?? 0, // see UserEntity.tokenVersion
        jti,
      };

      return {
        status: HttpStatus.OK,
        message: 'Login with google successful',
        access_token: this.jwtService.sign(payload),
        jti,
        data: await this.toSessionUser(myData),
      };
    } catch (error) {
      console.error('Google sign-in failed:', error.message);
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'An error occurred during login',
        error: error.message,
      };
    }
  }

  // Email/password login for existing accounts - verifies the caller's
  // Firebase ID token (obtained from signInWithEmailAndPassword on the
  // frontend) server-side and takes the email from the VERIFIED token,
  // exactly like googleSignIn. This never checks this backend's own
  // separately-stored bcrypt password (see signIn()) - that old dual-store
  // design meant Firebase's forgot-password reset (the only reset flow
  // that exists) changed Firebase's copy but not this one, so a user could
  // "successfully" reset their password and still fail the very next login
  // against the stale backend hash. Firebase is now the only password
  // check; this endpoint only looks up an existing account by the verified
  // email and never creates one (unlike googleSignIn, whose first-time
  // Google login legitimately does).
  async firebaseSignIn(authHeader?: string) {
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : null;

    if (!token) {
      return { status: HttpStatus.UNAUTHORIZED, message: 'Missing session' };
    }

    let decoded: { email?: string };
    try {
      decoded = await verifyFirebaseIdToken(token);
    } catch (verifyError: any) {
      console.error('Firebase token verification failed:', verifyError.message);
      return {
        status: HttpStatus.UNAUTHORIZED,
        message: 'Invalid or expired session',
      };
    }

    if (!decoded.email) {
      return { status: HttpStatus.UNAUTHORIZED, message: 'Account has no email' };
    }

    try {
      const myData = await this.userRepo.findOne({
        where: { email: decoded.email },
      });

      if (!myData) {
        return { status: HttpStatus.NOT_FOUND, message: 'User not found' };
      }

      const jti = uuidv4();
      const payload = {
        email: myData.email,
        sub: myData.id,
        role: myData.role,
        tv: myData.tokenVersion ?? 0, // see UserEntity.tokenVersion
        jti,
      };

      return {
        status: HttpStatus.OK,
        message: 'Login successful',
        access_token: this.jwtService.sign(payload),
        jti,
        data: await this.toSessionUser(myData),
      };
    } catch (error) {
      console.error('Firebase sign-in failed:', error.message);
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'An error occurred during login',
        error: error.message,
      };
    }
  }

  // update admin profile
  async updateAdmin(myDto: AdminForm, email: string) {
    try {
      if (myDto.password) {
        myDto = {
          ...myDto,
          password: await bcrypt.hash(myDto.password, await bcrypt.genSalt()),
        };
      }

      const result = await this.adminRepo.update({ email: email }, myDto);
      if (result.affected === 0) {
        return 'Admin not found';
      } else {
        return 'Admin updated';
      }
    } catch (err) {
      // An error occurred during the update operation
      console.error(err);
      return 'Update failed';
    }
  }

  /**
   * A product combined into another (docs/COMBINE_PRODUCTS.md) holds
   * nothing any more and only redirects: editing, restocking or publishing
   * it would bring back a second copy of the design. Refused with where it
   * went.
   */
  private async assertNotCombined(productId: number) {
    const [row] = await this.productRepo.manager.query(
      `SELECT "mergedIntoId" FROM product WHERE id = $1`,
      [Number(productId)],
    );
    if (row?.mergedIntoId != null) {
      throw new HttpException(
        `This product was combined into product #${row.mergedIntoId}. Edit that product instead.`,
        HttpStatus.CONFLICT,
      );
    }
  }

  // publish product
  async publishProduct(id: number, publishable: boolean): Promise<void> {
    const product = await this.productRepo.findOneBy({ id });

    if (!product) {
      throw new NotFoundException(`Product with ID ${id} not found.`);
    }
    if (publishable) await this.assertNotCombined(id);

    product.publishable = publishable;
    await this.productRepo.save(product);
  }

  // delete banner
  async deleteBanner(id: number) {
    const myData = await this.bannerRepo.findOneBy({ id });
    if (myData) return this.bannerRepo.delete(myData);
    throw new NotFoundException(`Banner with ID ${id} not found.`);
  }

  // delete a cart item
  async deleteCartItem(id: string) {
    // Only items still in the cart: one that belongs to an order is history.
    const myData = await this.cartRepo.findOneBy({
      uniqueId: id,
      isBought: false,
    });
    if (myData) {
      return this.cartRepo.delete(myData.id);
    }
    throw new NotFoundException(`Cart item with ID ${id} not found.`);
  }

  // delete customization request
  async deleteCustomizationReq(id: number) {
    // Find the request first
    const myData = await this.customReqRepo.findOneBy({ id });

    if (!myData) {
      throw new NotFoundException(`Custom request with ID ${id} not found.`);
    }

    // Delete related custom images
    await this.customImgRepo.delete({ customReq: myData });

    // Delete related custom texts
    await this.customTextRepo.delete({ customReq: myData });

    // Finally delete the main request
    return this.customReqRepo.delete(myData.id);
  }

  // delete a history
  // Deleting an order hides it (isDraft) and puts its stock back - unless it
  // was already cancelled/returned, in which case that already happened
  // (putBackStock never puts a unit back twice).
  async deleteHistory(id: string) {
    this.variantStock.assertReady();
    return this.buyingHistoryRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(this.buyingHistoryRepo.target);
      const historyEntry = await repo.findOneBy({ trackingToken: id });

      if (!historyEntry) {
        throw new NotFoundException(`History with ID ${id} not found.`);
      }

      // Delete the cart entry / make draft
      historyEntry.isDraft = true;
      const res = await repo.save(historyEntry);
      await this.putBackWholeOrder(manager, historyEntry.id);
      return res;
    });
  }

  // delete carts
  // Same proof of ownership as updateCartQuantity: the items must belong to
  // the caller's email. Cart ids are sequential integers, so without the
  // email check anyone could empty every customer's cart by counting up.
  async deleteCarts(cartArray: string[], email?: string) {
    if (!email || !Array.isArray(cartArray) || cartArray.length === 0) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }

    // delete() can't filter on a relation, so resolve the owned ids first.
    const owned = await this.cartRepo.find({
      select: { id: true },
      where: {
        id: In(cartArray),
        isBought: false,
        customer: { email },
      },
    });
    if (owned.length === 0) {
      return { affected: 0 };
    }

    return this.cartRepo.delete({ id: In(owned.map((c) => c.id)) });
  }

  // view all product
  // Filters come only from parseProductListFilter (or internal callers) and are
  // always bound as parameters - never hand a caller's value to andWhere().
  async viewAllProducts(filters: ProductListFilter = {}) {
    try {
      const query = this.productRepo
        .createQueryBuilder('product')
        .leftJoinAndSelect('product.color', 'color')
        .leftJoinAndSelect('product.fabric', 'fabric')
        .leftJoinAndSelect('product.productPictures', 'productPicture')
        .leftJoinAndSelect('product.pscs', 'psc')
        .leftJoinAndSelect('psc.category', 'subSubCategory')
        .leftJoinAndSelect('psc.size', 'size')
        // combined into another product: listed on the combine page only
        .where('product.mergedIntoId IS NULL');
      if (typeof filters?.publishable === 'boolean') {
        query.andWhere('product.publishable = :publishable', {
          publishable: filters.publishable,
        });
      }
      const products = await query.getMany();


      return products;
    } catch (error) {
      console.error('Error finding products:', error);
      throw error;
    }
  }

  // view related products
  async viewRelatedProducts(category: number, excludeId: number) {
    try {
      const products = await this.productRepo
        .createQueryBuilder('product')
        .addSelect('RANDOM()', 'rand') // ✅ Include RANDOM() in select list
        .leftJoinAndSelect('product.productPictures', 'productPicture')
        .leftJoinAndSelect('product.pscs', 'psc')
        .leftJoinAndSelect('psc.category', 'category')
        // series and category: the storefront's Kids / Toddler badge
        .leftJoinAndSelect('category.category', 'series')
        .leftJoinAndSelect('series.category', 'mainCategory')
        .leftJoinAndSelect('psc.size', 'size')
        .where('category.id = :catId', { catId: category })
        .andWhere('product.id != :excludeId', { excludeId })
        .orderBy('rand') // ✅ Order by the alias we just selected
        .take(4)
        .getMany();

      return products;
    } catch (error) {
      console.error('Error finding related products:', error);
      throw error;
    }
  }

  // Split a search string into words and escape LIKE wildcards so a customer
  // typing "50%" or "_" matches literally instead of matching everything.
  private searchTokens(searchQuery: unknown): string[] {
    if (typeof searchQuery !== 'string') return [];
    return searchQuery
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)
      .map((token) => token.replace(/[\\%_]/g, '\\$&'));
  }

  // Published products where every word matches at least one of `columns`
  // (case-insensitive), so "hoodie zipper" finds "Zipper Hoodie".
  private publishedSearchQuery(tokens: string[], columns: string[]) {
    const query = this.productRepo
      .createQueryBuilder('product')
      .where('product.publishable = true');

    tokens.forEach((token, index) => {
      query.andWhere(
        new Brackets((qb) => {
          columns.forEach((column) =>
            qb.orWhere(`${column} ILIKE :token${index}`, {
              [`token${index}`]: `%${token}%`,
            }),
          );
        }),
      );
    });

    return query;
  }

  // get product by query (storefront search results)
  async getProductByQuery(searchQuery: string) {
    const tokens = this.searchTokens(searchQuery);
    if (tokens.length === 0) return [];

    try {
      // Match on a lean join first: filtering the eager joins below directly
      // would trim each product's sizes/pictures down to the matching rows.
      const matches = await this.publishedSearchQuery(tokens, [
        'product.name',
        'product.tags',
        'matchCategory.name',
        'matchColor.name',
      ])
        .leftJoin('product.color', 'matchColor')
        .leftJoin('product.pscs', 'matchPsc')
        .leftJoin('matchPsc.category', 'matchCategory')
        .select('product.id', 'id')
        .distinct(true)
        .getRawMany<{ id: number }>();

      const ids = matches.map((match) => match.id);
      if (ids.length === 0) return [];

      const products = await this.productRepo
        .createQueryBuilder('product')
        .leftJoinAndSelect('product.color', 'color')
        .leftJoinAndSelect('product.fabric', 'fabric')
        .leftJoinAndSelect('product.productPictures', 'productPicture')
        .leftJoinAndSelect('product.pscs', 'psc')
        .leftJoinAndSelect('psc.category', 'subSubCategory')
        // series and category: the storefront's Kids / Toddler badge
        .leftJoinAndSelect('subSubCategory.category', 'series')
        .leftJoinAndSelect('series.category', 'mainCategory')
        .leftJoinAndSelect('psc.size', 'size')
        .where('product.id IN (:...ids)', { ids })
        .orderBy('product.createdAt', 'DESC')
        .addOrderBy('product.id', 'DESC')
        .getMany();

      return products;
    } catch (error) {
      console.error('Error searching products:', error);
      throw error;
    }
  }

  // get product by query (search-bar dropdown suggestions)
  async getLessProductByQuery(searchQuery: string) {
    const tokens = this.searchTokens(searchQuery);
    if (tokens.length === 0) return [];

    try {
      const products = await this.publishedSearchQuery(tokens, [
        'product.name',
        'product.tags',
      ])
        .orderBy('product.createdAt', 'DESC')
        .addOrderBy('product.id', 'DESC')
        .limit(5)
        .getMany();

      return products;
    } catch (error) {
      console.error('Error searching products:', error);
      throw error;
    }
  }

  // view all buying histories
  // NOTE: kept response shape (a bare array) and behavior unchanged on
  // purpose — useOrder.js (my-orders, dashboard, legacy order-details)
  // depends on this exact contract. Only the courier-info fetch was
  // switched to the shared cache. The admin order-list page now calls
  // getGroupedBuyingHistories below instead, which paginates correctly.
  async getAllBuyingHistories(
    email: string,
    page = 1,
    limit = 20,
    allItems = false,
    isVerifiedAdmin = false,
  ) {
    // A verified admin doesn't need to prove ownership of any particular
    // email - only the non-admin (verified-Firebase-customer) path needs
    // one, and the guard already guarantees it's set when isVerifiedAdmin
    // is false.
    if (!isVerifiedAdmin) {
      if (!email) {
        throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
      }

      const user = await this.getUserByEmail(email);
      if (!user) {
        throw new UnauthorizedException(`User not found for email: ${email}`);
      }
    }

    // Build Query
    const qb = this.cartRepo
      .createQueryBuilder('cart')
      .leftJoinAndSelect('cart.history', 'history')
      .leftJoinAndSelect('history.deliveryStatus', 'deliveryStatus')
      .leftJoinAndSelect('history.paymentMethod', 'paymentMethod')
      .leftJoinAndSelect('cart.customer', 'customer')
      .leftJoinAndSelect('cart.product', 'product')

      // 🔥 Restore all category levels
      .leftJoinAndSelect('cart.category', 'category')
      .leftJoinAndSelect('category.category', 'parentCategory')
      .leftJoinAndSelect('parentCategory.category', 'grandParentCategory')

      .where('cart.isBought = :isBought', { isBought: true })
      .orderBy('history.id', 'DESC');

    // Only a verified admin JWT unlocks seeing every customer's orders -
    // never derived from the (client-supplied, unverified) email above,
    // or anyone could see everyone's orders by naming an admin's address.
    if (!isVerifiedAdmin) {
      qb.andWhere('customer.email = :email', { email });
    }

    // ⬇ Only apply pagination when allItems is false
    if (!allItems) {
      const skip = (page - 1) * limit;
      qb.skip(skip).take(limit);
    }

    // Execute query
    const cartsWithHistory = await qb.getMany();

    // Courier data fetch, capped concurrency → avoids tripping the
    // courier API's rate limit when a page has many orders. Served from
    // the in-memory cache when the status is already known/terminal.
    await this.mapWithConcurrency(cartsWithHistory, 5, async (cart) => {
      const trackingToken = cart.history?.trackingToken;
      if (!trackingToken) return cart;

      try {
        const courierInfo = await this.getCachedCourierInfo(trackingToken);

        if (courierInfo?.data) {
          cart.history.courierInfo = courierInfo.data;

          if (courierInfo.data.order_status) {
            cart.history.deliveryStatus.name =
              courierInfo.data.order_status.toUpperCase();
          }
        }
      } catch (err: any) {
        console.error('Courier API failed:', trackingToken, err.message);
      }

      return cart;
    });

    return cartsWithHistory;
  }

  // Grouped/paginated order list for the admin order-management page.
  //
  // Pagination is done in two steps because a single "order" (history row)
  // can span multiple cart rows (one per product). Paginating cart rows
  // directly — like getAllBuyingHistories above does — can split one
  // order's products across two pages and makes total/hasNextPage
  // impossible to know.
  //   1) find which history ids belong on the requested page (+ total count)
  //   2) fetch full cart/product/category rows only for those history ids
  async getGroupedBuyingHistories(
    email: string,
    page = 1,
    limit = 20,
    allItems = false,
    search?: string,
    status?: string,
    region?: string,
    hideCancelled = false,
    isVerifiedAdmin = false,
  ) {
    if (!email) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }

    const user = await this.getUserByEmail(email);
    if (!user) {
      throw new UnauthorizedException(`User not found for email: ${email}`);
    }

    // Derived only from the verified JWT on the request, never from the
    // (client-supplied) email above - see getAllBuyingHistories.
    const isAdmin = isVerifiedAdmin;

    // Shared filters, applied identically to the count/id query and the
    // detail query so pagination and the fetched rows always agree.
    const applyFilters = (qb: SelectQueryBuilder<CartsEntity>) => {
      qb.leftJoin('cart.history', 'history')
        .leftJoin('history.deliveryStatus', 'deliveryStatus')
        .leftJoin('cart.customer', 'customer')
        .leftJoin('cart.product', 'product')
        .where('cart.isBought = :isBought', { isBought: true })
        .andWhere('history.isDraft = :isDraft', { isDraft: false });

      if (!isAdmin) {
        qb.andWhere('customer.email = :email', { email });
      }

      if (search) {
        qb.andWhere(
          '(customer.name ILIKE :search OR history.fullName ILIKE :search OR history.phone_no ILIKE :search OR product.name ILIKE :search)',
          { search: `%${search}%` },
        );
      }

      if (status && status !== 'all') {
        qb.andWhere('LOWER(deliveryStatus.name) = LOWER(:status)', {
          status,
        });
      }

      if (region && region !== 'all') {
        qb.andWhere('LOWER(history.region) = LOWER(:region)', { region });
      }

      if (hideCancelled) {
        qb.andWhere('LOWER(deliveryStatus.name) != :cancelled', {
          cancelled: 'cancelled',
        });
      }

      return qb;
    };

    const { count } = await applyFilters(
      this.cartRepo.createQueryBuilder('cart'),
    )
      .select('COUNT(DISTINCT history.id)', 'count')
      .getRawOne();
    const total = Number(count) || 0;

    // Revenue stats are computed over the whole filtered set (not just the
    // current page), so the summary cards stay correct while paging.
    // deliveryFee lives on `history`, one row per order — summing it across
    // joined cart rows would multiply it by the item count, so it's summed
    // separately from distinct (history.id, deliveryFee) pairs.
    const { itemsTotal } = await applyFilters(
      this.cartRepo.createQueryBuilder('cart'),
    )
      .select('COALESCE(SUM(cart.totalPrice), 0)', 'itemsTotal')
      .getRawOne();

    const feeRows = await applyFilters(this.cartRepo.createQueryBuilder('cart'))
      .select('history.id', 'id')
      .addSelect('history.deliveryFee', 'fee')
      .distinct(true)
      .getRawMany();
    const deliveryFeeTotal = feeRows.reduce(
      (sum, row) => sum + (Number(row.fee) || 0),
      0,
    );

    const totalRevenue = (Number(itemsTotal) || 0) + deliveryFeeTotal;
    const avgOrderValue = total > 0 ? totalRevenue / total : 0;

    const idQb = applyFilters(this.cartRepo.createQueryBuilder('cart'))
      .select('history.id', 'id')
      .distinct(true)
      .orderBy('history.id', 'DESC');

    if (!allItems) {
      idQb.offset((page - 1) * limit).limit(limit);
    }

    const historyIds = (await idQb.getRawMany()).map((row) => row.id);

    if (historyIds.length === 0) {
      return {
        data: [],
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: limit ? Math.ceil(total / limit) : total > 0 ? 1 : 0,
        totalRevenue,
        avgOrderValue,
      };
    }

    const cartsWithHistory = await this.cartRepo
      .createQueryBuilder('cart')
      .leftJoinAndSelect('cart.history', 'history')
      .leftJoinAndSelect('history.deliveryStatus', 'deliveryStatus')
      .leftJoinAndSelect('history.paymentMethod', 'paymentMethod')
      .leftJoinAndSelect('cart.customer', 'customer')
      .leftJoinAndSelect('cart.product', 'product')

      // 🔥 Restore all category levels
      .leftJoinAndSelect('cart.category', 'category')
      .leftJoinAndSelect('category.category', 'parentCategory')
      .leftJoinAndSelect('parentCategory.category', 'grandParentCategory')

      .where('cart.isBought = :isBought', { isBought: true })
      .andWhere('history.id IN (:...historyIds)', { historyIds })
      .orderBy('history.id', 'DESC')
      .getMany();

    // Courier data fetch, capped concurrency → avoids tripping the
    // courier API's rate limit when a page has many orders. Served from
    // the in-memory cache when the status is already known/terminal.
    await this.mapWithConcurrency(cartsWithHistory, 5, async (cart) => {
      const trackingToken = cart.history?.trackingToken;
      if (!trackingToken) return cart;

      try {
        const courierInfo = await this.getCachedCourierInfo(trackingToken);

        if (courierInfo?.data) {
          cart.history.courierInfo = courierInfo.data;

          if (courierInfo.data.order_status) {
            cart.history.deliveryStatus.name =
              courierInfo.data.order_status.toUpperCase();
          }
        }
      } catch (err: any) {
        console.error('Courier API failed:', trackingToken, err.message);
      }

      return cart;
    });

    return {
      data: cartsWithHistory,
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages: limit ? Math.ceil(total / limit) : 1,
      totalRevenue,
      avgOrderValue,
    };
  }

  // Counts of work waiting on an admin, for the sidebar badges. The admin
  // client polls this, so it is three COUNT queries and nothing else - no
  // rows loaded. Each count mirrors what its admin list shows as "new":
  // - newOrders: non-draft orders with at least one bought cart (the orders
  //   list's filter) that are not yet ticked as checked
  // - newCustomizations: unchecked customization requests, counted per
  //   groupId since the list shows one row per group and checks a whole
  //   group at once
  // - pendingRequests: cancel/return requests neither approved nor rejected
  async getAdminBadgeCounts() {
    const [orderRow, customRow, pendingRequests] = await Promise.all([
      this.cartRepo
        .createQueryBuilder('cart')
        .innerJoin('cart.history', 'history')
        .select('COUNT(DISTINCT history.id)', 'count')
        .where('cart.isBought = :isBought', { isBought: true })
        .andWhere('history.isDraft = :isDraft', { isDraft: false })
        .andWhere('history.isChecked = :isChecked', { isChecked: false })
        .getRawOne(),
      this.customReqRepo
        .createQueryBuilder('req')
        .select('COUNT(DISTINCT req.groupId)', 'count')
        .where('req.isChecked = :isChecked', { isChecked: false })
        .getRawOne(),
      this.returnRepo.count({
        where: { isApproved: false, rejectedAt: IsNull() },
      }),
    ]);

    return {
      newOrders: Number(orderRow?.count) || 0,
      newCustomizations: Number(customRow?.count) || 0,
      pendingRequests,
    };
  }

  // Lightweight aggregates for the admin dashboard: no product/category/courier
  // joins (unlike getGroupedBuyingHistories), and cancelled/returned orders are
  // always excluded since they shouldn't count toward sales performance.
  async getDashboardStats(startDate?: string, endDate?: string) {
    const applyFilters = (qb: SelectQueryBuilder<CartsEntity>) => {
      qb.leftJoin('cart.history', 'history')
        .leftJoin('history.deliveryStatus', 'deliveryStatus')
        .leftJoin('cart.customer', 'customer')
        .where('cart.isBought = :isBought', { isBought: true })
        .andWhere('history.isDraft = :isDraft', { isDraft: false })
        .andWhere('LOWER(deliveryStatus.name) NOT IN (:...excludedStatuses)', {
          excludedStatuses: ['cancelled', 'returned'],
        });

      if (startDate) {
        qb.andWhere('history.BuyingDate >= :startDate', { startDate });
      }
      if (endDate) {
        qb.andWhere('history.BuyingDate <= :endDate', { endDate });
      }

      return qb;
    };

    // One row per order (history) in range - cheap, no product/category/courier joins.
    const historyRows: {
      id: number;
      buyingDate: Date;
      deliveryFee: string;
      email: string | null;
    }[] = await applyFilters(this.cartRepo.createQueryBuilder('cart'))
      .select('history.id', 'id')
      .addSelect('history.BuyingDate', 'buyingDate')
      .addSelect('history.deliveryFee', 'deliveryFee')
      .addSelect('customer.email', 'email')
      .distinct(true)
      .getRawMany();

    // Item totals summed separately (and grouped by month) so joined cart
    // rows don't multiply deliveryFee the way summing per-cart-row would.
    const itemsTotalRows: { month: string; itemsTotal: string }[] =
      await applyFilters(this.cartRepo.createQueryBuilder('cart'))
        .select("TO_CHAR(history.BuyingDate, 'YYYY-MM')", 'month')
        .addSelect('COALESCE(SUM(cart.totalPrice), 0)', 'itemsTotal')
        .groupBy("TO_CHAR(history.BuyingDate, 'YYYY-MM')")
        .getRawMany();

    const itemsTotalByMonth = new Map(
      itemsTotalRows.map((row) => [row.month, Number(row.itemsTotal) || 0]),
    );

    const totalOrders = historyRows.length;
    const totalDeliveryFee = historyRows.reduce(
      (sum, row) => sum + (Number(row.deliveryFee) || 0),
      0,
    );
    const totalItems = itemsTotalRows.reduce(
      (sum, row) => sum + (Number(row.itemsTotal) || 0),
      0,
    );
    const totalSales = totalItems + totalDeliveryFee;
    const avgOrderValue = totalOrders > 0 ? totalSales / totalOrders : 0;

    const ordersByEmail = new Map<string, number>();
    for (const row of historyRows) {
      if (!row.email) continue;
      ordersByEmail.set(row.email, (ordersByEmail.get(row.email) || 0) + 1);
    }
    const uniqueCustomers = ordersByEmail.size;
    const repeatCustomers = [...ordersByEmail.values()].filter(
      (count) => count > 1,
    ).length;

    const monthlyOrders = new Map<string, { orders: number; fee: number }>();
    for (const row of historyRows) {
      const month = new Date(row.buyingDate).toISOString().slice(0, 7);
      const entry = monthlyOrders.get(month) || { orders: 0, fee: 0 };
      entry.orders += 1;
      entry.fee += Number(row.deliveryFee) || 0;
      monthlyOrders.set(month, entry);
    }

    const months = new Set([
      ...monthlyOrders.keys(),
      ...itemsTotalByMonth.keys(),
    ]);
    const monthlyTrend = [...months].sort().map((month) => {
      const entry = monthlyOrders.get(month) || { orders: 0, fee: 0 };
      const items = itemsTotalByMonth.get(month) || 0;
      return {
        month,
        orders: entry.orders,
        sales: items + entry.fee,
      };
    });

    return {
      totalSales,
      totalOrders,
      uniqueCustomers,
      repeatCustomers,
      avgOrderValue,
      monthlyTrend,
    };
  }

  async getOrderGroupByHistoryId(historyId: string) {
    const qb = this.cartRepo
      .createQueryBuilder('cart')
      .leftJoinAndSelect('cart.history', 'history')
      .leftJoinAndSelect('history.deliveryStatus', 'deliveryStatus')
      .leftJoinAndSelect('history.paymentMethod', 'paymentMethod')
      .leftJoinAndSelect('cart.customer', 'customer')
      .leftJoinAndSelect('cart.product', 'product')
      // The colour + size sold: its own price lets the page work out the
      // price before discount of lines ordered before regularUnitPrice.
      .leftJoinAndSelect('cart.variant', 'variant')

      // 🔥 Restore full category chain
      .leftJoinAndSelect('cart.category', 'category')
      .leftJoinAndSelect('category.category', 'parentCategory')
      .leftJoinAndSelect('parentCategory.category', 'grandParentCategory')

      .where('cart.isBought = :isBought', { isBought: true })
      .andWhere('history.id = :historyId', { historyId });

    const carts = await qb.getMany();

    // Attach courier info, capped concurrency (same reasoning as above).
    // Mirrors the same deliveryStatus.name sync as getAllBuyingHistories so
    // the order-details page never shows a different status than the list.
    await this.mapWithConcurrency(carts, 5, async (cart) => {
      const token = cart.history?.trackingToken;
      if (!token) return cart;

      try {
        const courierInfo = await this.getCachedCourierInfo(token);
        if (courierInfo?.data) {
          cart.history.courierInfo = courierInfo.data;

          if (courierInfo.data.order_status) {
            cart.history.deliveryStatus.name =
              courierInfo.data.order_status.toUpperCase();
          }
        }
      } catch (_) {}

      return cart;
    });

    return carts;
  }

  async updateOrderNote(historyId: number, note: string) {
    const normalizedNote = typeof note === 'string' ? note.trim() : '';

    if (!normalizedNote) {
      throw new BadRequestException('Note is required');
    }

    if (normalizedNote.length > 250) {
      throw new BadRequestException('Note cannot exceed 250 characters');
    }

    const history = await this.buyingHistoryRepo.findOne({
      where: { id: historyId },
    });

    if (!history) {
      throw new NotFoundException('Order not found');
    }

    history.adminNote = normalizedNote;
    return this.buyingHistoryRepo.save(history);
  }

  // view all users / customers info
  // Customer list for staff with customers:view. Never send password
  // hashes (or the internal token version) to the browser.
  async getAllUsers() {
    const users = await this.userRepo.find();
    return users.map(({ password, tokenVersion, ...rest }) => rest);
  }

  // view all roles
  async getAllRoles() {
    return this.roleRepo.find();
  }

  // get history by id
  // email/phone are alternate proofs of ownership, not additive - a guest's
  // "identity" is just a synthetic email invented client-side and kept in
  // that browser's localStorage (see utils/guestCustomer.js), so it's gone
  // the moment they switch browsers/devices or clear site data. phone_no is
  // durable info the guest actually knows and typed in themselves at
  // checkout, so it's accepted as a fallback when the email one doesn't
  // match. Neither check is skippable: the trackingToken alone identifies
  // an order, but not who is allowed to see it - that's still what the
  // email/phone check is for (see the IDOR note this replaced).
  async getBuyingHistoryByToken(token: string, email?: string, phone?: string) {
    if (!email && !phone) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }

    const relations = [
      'history',
      'history.deliveryStatus',
      'history.paymentMethod',
      'customer',
      'product',
      'category',
      'category.category',
      'category.category.category',
    ];

    let cartsWithHistory: CartsEntity[] = [];

    if (email) {
      cartsWithHistory = await this.cartRepo.find({
        where: {
          customer: { email },
          history: { trackingToken: token },
        },
        relations,
      });
    }

    if (cartsWithHistory.length === 0 && phone) {
      cartsWithHistory = await this.cartRepo.find({
        where: {
          history: { trackingToken: token, phone_no: phone },
        },
        relations,
      });
    }

    // Loop through each cart to attach courier info
    for (const cart of cartsWithHistory) {
      const trackingToken = cart.history?.trackingToken;
      if (trackingToken) {
        // Courier info is a nice-to-have. A Pathao outage (or a brand-new
        // order the courier has never heard of) must not make the whole
        // order lookup fail.
        try {
          const courierInfo = await this.getCachedCourierInfo(trackingToken);

          if (courierInfo?.data) {
            // Attach courier data to the history
            cart.history.courierInfo = courierInfo.data;

            // Update the delivery status dynamically (not saved to DB)
            if (courierInfo.data.order_status) {
              cart.history.deliveryStatus.name =
                courierInfo.data.order_status.toUpperCase();
            }
          }
        } catch (err) {
          console.error('Courier info unavailable:', err?.message);
        }
      }
    }

    return cartsWithHistory.map((cart) => this.toCustomerCart(cart));
  }

  async getBuyingHistoryStatusByToken(token: string) {
    const query = {
      where: { trackingToken: token },
      relations: ['deliveryStatus', 'paymentMethod'],
    };

    try {
      const cartsWithHistory = await this.buyingHistoryRepo.findOne(query);
      return cartsWithHistory;
    } catch (error) {
      // Handle error logging or other error handling mechanisms
      console.error(`Error fetching buying history: ${error}`);
      throw error;
    }
  }

  // view all coupons
  async getAllCoupons() {
    const coupons = await this.couponRepo.find();
    return coupons;
  }

  // get all delivery status
  async getAllDeliveryStatus() {
    const statuses = await this.deliveryStatusRepo.find();
    return statuses;
  }

  // get all payment methods
  async getAllPaymentMethod() {
    const methods = await this.paymentMethodRepo.find();
    return methods;
  }

  // view particular coupon
  async getParticularCoupon(id) {
    const coupon = await this.couponRepo.findOne(id);
    return coupon;
  }

  // disable coupon
  async disableCoupon(id) {
    const coupon = await this.getParticularCoupon(id);
    coupon.isEnable = false;
    await this.couponRepo.save(coupon);
  }

  // disable sub category
  async disableSubSubCategory(id: number) {
    const category = await this.subCategoryRepo.findOne({ where: { id } });

    if (!category) {
      throw new NotFoundException('Sub-category not found');
    }

    category.isDisabled
      ? (category.isDisabled = false)
      : (category.isDisabled = true);
    return this.subCategoryRepo.save(category);
  }

  // view all carts
  // Only ever the given email's own cart. This used to return EVERY
  // customer's cart when the email belonged to an admin - and the email is a
  // bare query param on a public route, so anyone who knew an admin's email
  // got everyone's carts. The admin-wide listing is getAllCartsForAdmin,
  // behind a real JWT guard.
  async getAllCarts(email: string) {
    if (!email) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }

    return this.cartRepo.find({
      where: { customer: { email } },
      relations: CART_LIST_RELATIONS,
      // in the order they were added: without it Postgres returns a line
      // just updated (quantity +/-) last, and the cart rows jump around
      order: { id: 'ASC' },
    });
  }

  // every customer's cart, for the admin "All Carts" page (route is
  // JWT + admin guarded)
  async getAllCartsForAdmin() {
    return this.cartRepo.find({
      relations: CART_LIST_RELATIONS,
      order: { id: 'ASC' },
    });
  }

  // view all product
  async viewAllBanners() {
    const options: FindManyOptions<BannerEntity> = {};
    const banners = await this.bannerRepo.find(options);
    return banners;
  }

  // view all colors
  async viewColors() {
    const options: FindManyOptions<ColorEntity> = {};
    const colors = await this.colorRepo.find(options);
    return colors;
  }

  // view all fabrics
  async viewFabrics() {
    const options: FindManyOptions<FabricEntity> = {};
    const fabrics = await this.fabricRepo.find(options);
    return fabrics;
  }

  // view product category
  // Every series with its menu group (the storefront's /categories/<slug>
  // pages resolve links from these, hidden series included).
  async viewProductCategories() {
    const options: FindManyOptions<CategoryEntity> = {
      relations: ['navGroup'],
      order: { serial: 'ASC', id: 'ASC' },
    };
    const categories = await this.categoryRepo.find(options);
    return categories;
  }

  // view popular items
  async viewPopularItems() {
    const targetCount = 18;
    let menProducts: any[] = [];
    let womenProducts: any[] = [];

    // fetch extra items to avoid duplicates issue
    menProducts = await this.productRepo
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.productPictures', 'productPictures')
      .leftJoinAndSelect('product.pscs', 'pscs')
      .leftJoinAndSelect('pscs.category', 'category')
      .leftJoinAndSelect('category.category', 'subCategory')
      .leftJoinAndSelect('subCategory.category', 'mainCategory')
      .leftJoinAndSelect('pscs.size', 'size')
      .where('mainCategory.isForMen = :isForMen', { isForMen: true })
      .orderBy('product.salesCount', 'DESC')
      .take(15) // fetch more than needed
      .getMany();

    womenProducts = await this.productRepo
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.productPictures', 'productPictures')
      .leftJoinAndSelect('product.pscs', 'pscs')
      .leftJoinAndSelect('pscs.category', 'category')
      .leftJoinAndSelect('category.category', 'subCategory')
      .leftJoinAndSelect('subCategory.category', 'mainCategory')
      .leftJoinAndSelect('pscs.size', 'size')
      .where('mainCategory.isForMen = :isForMen', { isForMen: false })
      .orderBy('product.salesCount', 'DESC')
      .take(15) // fetch more than needed
      .getMany();

    // combine both lists
    const men6 = menProducts.slice(0, 6);
    const women6 = womenProducts.slice(0, 6);

    const menRests = menProducts.slice(6, 15);
    const womenRests = womenProducts.slice(6, 15);

    const combined = [...men6, ...women6, ...menRests, ...womenRests];

    // remove duplicates by product name (case-insensitive)
    let uniqueProducts = combined.filter(
      (product, index, self) =>
        index ===
        self.findIndex(
          (p) => p.name.toLowerCase() === product.name.toLowerCase(),
        ),
    );

    // ensure only 12 items max
    if (uniqueProducts.length > targetCount) {
      uniqueProducts = uniqueProducts.slice(0, targetCount);
    }

    return uniqueProducts;
  }

  // view new arrivals
  async viewNewArrivals() {
    const options: FindManyOptions<NewArrivalEntity> = {
      where: { isActive: true },
      relations: ['subsub'],
      // Add the order property here
      order: {
        serial: 'ASC', // Use 'ASC' for 1, 2, 3... or 'DESC' for 10, 9, 8...
      },
    };

    const arrivals = await this.newArrivalRepo.find(options);
    // Older replacements were only marked with a 'discontinued' serial and
    // stayed active; keep hiding those.
    return arrivals.filter((arrival) => arrival.serial !== 'discontinued');
  }

  // ---- home page sections (admin-curated product rows) ----

  // Rows seeded on first run so the home page looks the same until an admin
  // edits it. `q` is the name search the storefront used to hard-code.
  private static readonly HOME_SECTION_SEEDS = [
    { eyebrow: 'ZIPPER', title: 'HOODIE', q: 'zipper hoodie' },
    { eyebrow: null, title: 'SWEATSHIRT', q: 'sweatshirt' },
    { eyebrow: 'KANGAROO POCKET', title: 'HOODIE', q: 'kangaroo' },
  ];

  private static readonly HOME_SECTION_LIMITS = {
    sections: 20,
    productsPerSection: 60,
    text: 80,
  };

  async onModuleInit() {
    try {
      if ((await this.homeSectionRepo.count()) > 0) return;

      const sections = [];
      for (const [position, seed] of AdminService.HOME_SECTION_SEEDS.entries()) {
        const products = await this.productRepo
          .createQueryBuilder('product')
          .select('product.id')
          .where('product.name ILIKE :q', { q: `%${seed.q}%` })
          .andWhere('product.publishable = true')
          .orderBy('product.id', 'ASC')
          .getMany();
        sections.push(
          this.homeSectionRepo.create({
            eyebrow: seed.eyebrow,
            title: seed.title,
            position,
            isActive: true,
            productIds: products.map((p) => p.id),
          }),
        );
      }
      await this.homeSectionRepo.save(sections);
    } catch (error) {
      // Never block startup over seed data; the admin can create sections.
      console.error('Could not seed home sections:', error);
    }
  }

  // Resolves each section's product ids to products, keeping the admin's
  // order and dropping products that were deleted (or, for the storefront,
  // unpublished).
  private async attachSectionProducts(
    sections: HomeSectionEntity[],
    onlyPublished: boolean,
  ) {
    const ids = [...new Set(sections.flatMap((s) => s.productIds))];
    const byId = new Map<number, ProductEntity>();

    if (ids.length > 0) {
      const query = this.productRepo
        .createQueryBuilder('product')
        .leftJoinAndSelect('product.color', 'color')
        .leftJoinAndSelect('product.fabric', 'fabric')
        .leftJoinAndSelect('product.productPictures', 'productPicture')
        .leftJoinAndSelect('product.pscs', 'psc')
        .leftJoinAndSelect('psc.category', 'subSubCategory')
        // series and category: the storefront's Kids / Toddler badge
        .leftJoinAndSelect('subSubCategory.category', 'series')
        .leftJoinAndSelect('series.category', 'mainCategory')
        .leftJoinAndSelect('psc.size', 'size')
        .where('product.id IN (:...ids)', { ids });
      if (onlyPublished) query.andWhere('product.publishable = true');
      (await query.getMany()).forEach((p) => byId.set(p.id, p));
    }

    return sections.map((section) => ({
      ...section,
      products: section.productIds
        .map((id) => byId.get(id))
        .filter((p): p is ProductEntity => Boolean(p)),
    }));
  }

  // Storefront feed: active sections in order, without empty ones.
  async viewHomeSections() {
    const sections = await this.homeSectionRepo.find({
      where: { isActive: true },
      order: { position: 'ASC', id: 'ASC' },
    });
    const resolved = await this.attachSectionProducts(sections, true);
    return resolved.filter((section) => section.products.length > 0);
  }

  // Admin editor feed: every section, including hidden and empty ones.
  async manageHomeSections() {
    const sections = await this.homeSectionRepo.find({
      order: { position: 'ASC', id: 'ASC' },
    });
    return this.attachSectionProducts(sections, false);
  }

  // Replaces the whole layout atomically; array order becomes display order.
  async saveHomeSections(input: any) {
    const limits = AdminService.HOME_SECTION_LIMITS;

    if (!Array.isArray(input) || input.length < 1) {
      throw new BadRequestException(
        'Keep at least one section - hide it instead of removing it.',
      );
    }
    if (input.length > limits.sections) {
      throw new BadRequestException(
        `You can have at most ${limits.sections} sections.`,
      );
    }

    const cleaned = input.map((raw, index) => {
      const label = `Section ${index + 1}`;
      const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
      const eyebrow = typeof raw?.eyebrow === 'string' ? raw.eyebrow.trim() : '';

      if (!title) throw new BadRequestException(`${label} needs a title.`);
      if (title.length > limits.text || eyebrow.length > limits.text) {
        throw new BadRequestException(
          `${label}: titles can be at most ${limits.text} characters.`,
        );
      }
      if (!Array.isArray(raw.productIds)) {
        throw new BadRequestException(`${label}: products are missing.`);
      }

      const productIds = [...new Set(raw.productIds.map(Number))] as number[];
      if (productIds.some((id) => !Number.isInteger(id) || id < 1)) {
        throw new BadRequestException(`${label}: invalid product.`);
      }
      if (productIds.length > limits.productsPerSection) {
        throw new BadRequestException(
          `${label}: at most ${limits.productsPerSection} products.`,
        );
      }

      return {
        eyebrow: eyebrow || null,
        title,
        position: index,
        isActive: raw.isActive !== false,
        productIds,
      };
    });

    const allIds = [...new Set(cleaned.flatMap((s) => s.productIds))];
    if (allIds.length > 0) {
      const found = await this.productRepo.find({
        select: { id: true },
        where: { id: In(allIds) },
      });
      if (found.length !== allIds.length) {
        throw new BadRequestException(
          'Some selected products no longer exist. Reload the page and try again.',
        );
      }
    }

    await this.homeSectionRepo.manager.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .delete()
        .from(HomeSectionEntity)
        .execute();
      await manager.save(
        HomeSectionEntity,
        cleaned.map((section) => manager.create(HomeSectionEntity, section)),
      );
    });

    return this.manageHomeSections();
  }

  // view genders
  async viewGenders() {
    const options: FindManyOptions<GenderEntity> = {};
    const genders = await this.genderRepo.find(options);
    return genders;
  }

  // view cancellation or return requests
  // Admin-only. Access is enforced by the route's JWT + admin guard - this
  // used to decide "is admin?" from a bare ?email= query param on a public
  // route, so anyone who knew an admin's email could read every request.
  async viewRequests() {
    const options: FindManyOptions<ReturnEntity> = {
      relations: ['cart', 'cart.customer', 'cart.history'],
    };
    const requests = await this.returnRepo.find(options);
    return requests;
  }

  // view product sub sub category
  async viewAllProductSubSubCategories() {
    // const options: FindManyOptions<SubSubCategoryEntity> = {};
    const subCategories = await this.subSubCategoryRepo.find({
      relations: ['category', 'category.category'],
    });
    return subCategories;
  }

  // view product sub category
  async viewAllProductSubCategories() {
    const subCategories = await this.subCategoryRepo.find({
      relations: ['category'],
    });
    return subCategories;
  }

  // view product sub-category
  async viewProductSubCategories(id: number) {
    const subCats = await this.subCategoryRepo.find({
      where: { category: { id: id } },
    });
    return subCats;
  }

  // view product sub sub-category
  async viewProductSubSubCategories(id: number) {
    const subCats = await this.subSubCategoryRepo.find({
      where: { category: { id: id } },
    });
    return subCats;
  }

  // view product size
  async viewProductSizes() {
    const options: FindManyOptions<SizeEntity> = {};
    const sizes = await this.sizeRepo.find(options);
    return sizes;
  }

  // view all views
  async viewAllProductsViews() {
    const options: FindManyOptions<ViewProductEntity> = {};
    const views = await this.viewRepo.find(options);
    return views;
  }

  // sync view count
  async syncViewCount() {
    try {
      // Step 1: Fetch all products
      const products = await this.productRepo.find();

      // Step 2: Iterate through products and calculate total views
      for (const product of products) {
        const { id: productId } = product;

        // Aggregate total views from the view_product table
        const result = await this.viewRepo
          .createQueryBuilder('view_product')
          .select('SUM(view_product.count)', 'totalViews')
          .where('view_product.productId = :productId', { productId })
          .getRawOne();

        const totalViews = parseInt(result.totalViews || 0, 10);

        // Update the product's totalViews field
        return await this.productRepo.update(productId, { totalViews });
      }

    } catch (error) {
      console.error('Error syncing view counts:', error.message);
      throw error;
    }
  }

  // sync sales count
  async syncSalesCount() {
    try {
      // Step 1: Get all bought carts
      const carts = await this.cartRepo.find({
        where: { isBought: true },
        relations: ['product'],
      });

      // Step 2: Count how many times each product appears
      const productCountMap: Record<number, number> = {};

      for (const cart of carts) {
        const productId = cart.product.id;
        productCountMap[productId] = (productCountMap[productId] || 0) + 1;
      }

      // Step 3: Update salesCount for each product
      for (const [productIdStr, count] of Object.entries(productCountMap)) {
        const productId = parseInt(productIdStr, 10);
        await this.productRepo.update(productId, { salesCount: count });
      }

      return carts;
    } catch (error) {
      console.error('Error syncing sales counts:', error.message);
      throw error;
    }
  }

  // Old inventory page: +/- stock per product_size_category row (type x
  // size). Stock is now shared by every type, so each row's change goes to
  // its size's variant. Refused when it is ambiguous: two rows of the same
  // size changed at once (they are the same stock now), or a product with
  // several colours (the row can't say which colour).
  async updateProductStock(
    productId: number,
    stockChanges: Record<string, number>,
  ) {
    const pscIds = Object.keys(stockChanges || {}).map(Number);
    if (pscIds.length === 0) {
      return { updated: 0 };
    }
    if (!pscIds.every(Number.isInteger)) {
      throw new BadRequestException('Invalid stock row id.');
    }

    // Scoping the lookup to this productId too means an id for a different
    // product can't sneak a stock change in under the wrong product's route.
    const pscs = await this.productSizeCategoryRepo.find({
      where: { id: In(pscIds), product: { id: productId } },
      relations: ['size'],
    });
    if (pscs.length !== pscIds.length) {
      throw new NotFoundException(
        'One or more size/category rows were not found for this product.',
      );
    }

    const manager = this.productSizeCategoryRepo.manager;
    this.variantStock.assertReady();
    await this.variantStock.ensureShared(manager, productId);
    const variants = await this.variantStock.variantsOfProducts(manager, [
      productId,
    ]);
    if (new Set(variants.map((v) => v.productColorId)).size > 1) {
      throw new HttpException(
        'This product has several colours. Change its stock on the product page, per colour.',
        HttpStatus.CONFLICT,
      );
    }

    const perVariant = new Map<number, number>();
    for (const psc of pscs) {
      const delta = Math.trunc(Number(stockChanges[psc.id]) || 0);
      if (delta === 0) continue;
      const sizeId = psc.size?.id ?? null;
      const v = variants.find((x) => x.sizeId === sizeId);
      if (!v) {
        throw new NotFoundException(
          `Size ${psc.size?.name ?? '(none)'} is not sold for this product.`,
        );
      }
      if (perVariant.has(v.id)) {
        throw new BadRequestException(
          `Size ${psc.size?.name ?? '(none)'}: stock is now shared by all product types, so change it once, not in each type.`,
        );
      }
      perVariant.set(v.id, delta);
    }
    return this.applyVariantStockChanges(productId, perVariant);
  }

  // +/- stock per variant of one product (new inventory page). Relative, in
  // one statement per variant, never below 0, so an order placed at the same
  // moment isn't undone.
  async updateVariantStock(
    productId: number,
    changes: Record<string, number>,
  ) {
    const perVariant = new Map<number, number>();
    for (const [rawId, rawDelta] of Object.entries(changes || {})) {
      const id = Number(rawId);
      const delta = Number(rawDelta);
      if (!Number.isInteger(id) || !Number.isInteger(delta)) {
        throw new BadRequestException('Stock changes must be whole numbers.');
      }
      if (delta !== 0) perVariant.set(id, delta);
    }
    return this.applyVariantStockChanges(productId, perVariant);
  }

  private async applyVariantStockChanges(
    productId: number,
    perVariant: Map<number, number>,
  ) {
    this.variantStock.assertReady();
    if (perVariant.size === 0) return { updated: 0 };
    await this.assertNotCombined(productId);
    return this.productRepo.manager.transaction(async (m) => {
      const ids = [...perVariant.keys()].sort((a, b) => a - b);
      // Lock order: variants (lowest id first), then stock rows, then the
      // product - the same as checkout.
      const locked = await m.query(
        `SELECT id, retired FROM product_variant
          WHERE id = ANY($1::int[]) AND "productId" = $2 AND "categoryId" IS NULL
          ORDER BY id FOR UPDATE`,
        [ids, productId],
      );
      if (locked.length !== ids.length) {
        throw new NotFoundException(
          'One or more sizes were not found for this product.',
        );
      }
      if (locked.some((r) => r.retired)) {
        throw new HttpException(
          'One of these sizes is no longer sold. Reload the page.',
          HttpStatus.CONFLICT,
        );
      }
      const totalBefore = await this.variantStock.stockTotal(m, productId);
      for (const id of ids) {
        await m.query(
          `UPDATE product_variant SET stock = GREATEST(0, stock + $1), "updatedAt" = now() WHERE id = $2`,
          [perVariant.get(id), id],
        );
      }
      await this.variantStock.deriveStockRows(m, [productId]);
      // "In stock" label: off when nothing is left, back on when a sold-out
      // product gets stock again (see cameBackInStock).
      const totalAfter = await this.variantStock.stockTotal(m, productId);
      if (totalAfter <= 0) {
        await m.query(`UPDATE product SET "ifStock" = false WHERE id = $1`, [
          productId,
        ]);
      } else if (cameBackInStock(totalBefore, totalAfter)) {
        await m.query(`UPDATE product SET "ifStock" = true WHERE id = $1`, [
          productId,
        ]);
      }
      return { updated: ids.length };
    });
  }

  // get category by name
  async getCategoryByName(name) {
    return await this.categoryRepo.findOneBy({ name: name });
  }

  // get sub category by name
  async getSubCategoryById(id) {
    return await this.subCategoryRepo.findOneBy({ id: id });
  }

  // get sub cat by id
  async getSubSubCategoryById(id) {
    return await this.subSubCategoryRepo.findOneBy({ id });
  }

  // check if wished
  async checkIfWished(productId, customerEmail) {

    // const getAllWish = await this.wishRepo.find(
    //   {
    //     relations: [
    //       'product',
    //       'customer'
    //     ]
    //   }
    // )


    const wished = await this.wishRepo.findOne({
      where: { product: { id: productId }, customer: { email: customerEmail } },
    });


    return { isWished: wished ? true : false, wished };
  }

  // get featured image by product id
  async getProductFtImage(productId) {
    const result = await this.productPicRepo.findOne({
      where: { isThumbnail: true, product: { id: productId } },
      // relations: ['color'],
    });
    return result;
  }

  // get category by id
  async getBannerById(id) {
    return await this.bannerRepo.findOneBy({ id });
  }

  // get size by id
  async getSizeById(id) {
    return await this.sizeRepo.findOneBy({ id });
  }

  // get size by name
  async getSizeByName(name: string) {
    return await this.sizeRepo.findOneBy({ name });
  }

  // get cart by id
  async getCartById(id) {
    return await this.cartRepo.findOneBy({ id });
  }

  // get Product by id
  async getPaymentMethodById(id) {
    return await this.paymentMethodRepo.findOneBy({ id });
  }

  // Cash on delivery and pay-at-pickup are ids 1 and 8 in production, but
  // ids depend on insert order (the dev seed puts Cash on Delivery at 4), and
  // a missing row silently saved orders with no payment method, which
  // crashed the order page. Use the id when that row exists, else match by
  // name. (Patterns live in payment-methods/payment-method-rules.ts.)
  async getPayLaterMethod(kind: PayLaterKind) {
    const { id, name } = PAY_LATER_METHODS[kind];
    const byId = await this.getPaymentMethodById(id);
    if (byId) return byId;
    const all = await this.paymentMethodRepo.find();
    return all.find((method) => name.test(method.name || '')) || null;
  }

  // True for cash on delivery / pay at pickup: the money hasn't been taken yet.
  isPayLaterMethod(method) {
    return isPayLaterMethod(method);
  }

  // get color by id
  async getColorById(id) {
    return await this.colorRepo.findOneBy({ id });
  }

  // get customer by id
  async getCustomerById(id) {
    return await this.userRepo.findOneBy({ uniqueId: id });
  }

  // get customer by email
  async getUserByEmail(email) {
    return await this.userRepo.findOneBy({ email: email });
  }

  // get color by name
  async getColorByName(name: string) {
    return await this.colorRepo.findOneBy({ name: name });
  }

  // get customer by id
  async getDeliveryStatusById(id) {
    return await this.deliveryStatusRepo.findOneBy({ id });
  }

  // get coupon by id
  async getCouponById(id) {
    return await this.couponRepo.findOneBy({ id });
  }

  // get Product by category id
  async getProductByCat(name) {
    //get all the products where category name == name
    const products = await this.productRepo.find({
      where: {
        pscs: { category: { category: { category: { name } } } },
        publishable: true,
      },
      relations: [
        'color',
        'fabric',
        'productPictures',
        'pscs',
        'pscs.category',
        'pscs.category.category.category',
        'pscs.size',
      ],
    });

    return products;
  }

  // get publishabe products
  async getPublishableProductsBySubSubCatId(subCategoryId) {
    try {
      const products = await this.getProductBySubSubCatId(subCategoryId);
      const publishableProducts = products.filter(
        (product) => product.publishable,
      );

      return publishableProducts;
    } catch (error) {
      console.error('Error finding publishable products:', error);
      throw error;
    }
  }

  // get Product by sub sub category id
  async getProductBySubSubCatId(subCategoryId) {
    try {
      const products = await this.productRepo
        .createQueryBuilder('product')
        .leftJoinAndSelect('product.color', 'color')
        .leftJoinAndSelect('product.fabric', 'fabric')
        .leftJoinAndSelect('product.productPictures', 'productPicture')
        .leftJoinAndSelect('product.pscs', 'psc')
        .leftJoinAndSelect('psc.category', 'subSubCategory')
        .leftJoinAndSelect('subSubCategory.category', 'subCategory')
        .leftJoinAndSelect('subCategory.category', 'category')
        .leftJoinAndSelect('psc.size', 'size')
        .where('subSubCategory.id = :subCategoryId', { subCategoryId })
        .getMany();

      return products;
    } catch (error) {
      console.error('Error finding products:', error);
      throw error;
    }
  }

  // ProductService
  async getProductById(id) {
    return await this.productRepo.findOne({
      where: { productId: id },
      relations: [
        'color',
        'fabric',
        'productPictures',
        'pscs',
        'pscs.category',
        'pscs.category.category.category',
        // the product page's type picker says "Adults, Men" (utils/variants.js typeLabel)
        'pscs.category.category.category.navGroup',
        'pscs.size',
      ],
      // listings in the order they were entered: unordered, Postgres returns
      // rows as stored, and a stock change rewrites (moves) them, which
      // reshuffled the product page's sizes (S M L XL -> L XL M S)
      order: { pscs: { id: 'ASC' } },
    });
  }

  // (Series and category renames: src/Admin/menu/menu.service.ts.)

  // update product type name
  async updateProductTypeName(id: number, myDto: { name: string }) {
    const existing = await this.subSubCategoryRepo.findOne({
      where: { id: Number(id) },
    });

    if (!existing) {
      throw new NotFoundException(`Product type with ID ${id} not found`);
    }

    return this.subSubCategoryRepo.update(
      { id: Number(id) },
      { name: myDto.name },
    );
  }

  // update customized request
  async updateCustomReq(id: string, myDto: any) {
    // find existing records
    const existing = await this.customReqRepo.find({
      where: { groupId: id },
    });

    if (!existing || existing.length === 0) {
      throw new NotFoundException(`Product type with groupId ${id} not found`);
    }

    // update each item
    const updatedItems = existing.map((item) => {
      return this.customReqRepo.merge(item, myDto);
    });

    await this.customReqRepo.save(updatedItems);

    return {
      message: `Updated ${updatedItems.length} records under groupId ${id}`,
      data: updatedItems,
    };
  }

  // update sub sub category by id
  async updateSubSubCategory(id: number, filename: string) {
    const res = await this.subSubCategoryRepo.update(id, { filename });


    return res;
  }

  // update user address
  async updateUserAddress(
    userId: number,
    updateAddressDto,
    verifiedEmail: string,
  ) {
    const user = await this.userRepo.findOne({ where: { id: userId } });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found.`);
    }

    // The id in the URL is just a client-supplied number - only the email
    // proven by the caller's Firebase token may actually be updated.
    if (user.email !== verifiedEmail) {
      throw new UnauthorizedException(
        'Cannot update another user\'s address.',
      );
    }

    user.name = updateAddressDto?.name || user.name;
    user.city = updateAddressDto?.city || user.city;
    user.region = updateAddressDto?.region || user.region;
    // user.postal_code = updateAddressDto?.postal_code
    user.address = updateAddressDto?.address || user.address;
    user.mbl_no = updateAddressDto?.mbl_no || user.mbl_no;

    return await this.userRepo.save(user);
  }

  // update banner by id
  async updateBanner(id: number, bannerDto) {
    const banner = await this.bannerRepo.findOneBy({ id });
    if (!banner) {
      throw new NotFoundException(`Banner with ID ${id} not found.`);
    }
    await this.bannerRepo.update(id, { ...bannerDto });
  }

  // update buying by id
  async updateBuyingHistory(token: string, updates: any) {
    const history = await this.buyingHistoryRepo.findOneBy({
      trackingToken: token,
    });

    if (!history) {
      throw new NotFoundException(`Buying history not found.`);
    }

    // Any other column (the order list uses this for the "checked" tick).
    // Not these: cancel/return go through the status timeline, which puts
    // stock back and lowers the totals, and the fee/identity must not be
    // set by hand here.
    const columnUpdates = { ...(updates || {}) };
    for (const key of [
      'id',
      'trackingToken',
      'carts',
      'deliveryStatus',
      'cancelDate',
      'returnDate',
      'deliveryFee',
      'orderedDeliveryFee',
      'isDraft',
    ]) {
      if (key in columnUpdates) {
        throw new HttpException(
          `"${key}" can't be changed here.`,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    Object.assign(history, columnUpdates);

    const result = await this.buyingHistoryRepo.save(history);
    return result;
  }

  // update role by id
  async updateRoleById(id: number, dto) {
    try {
      const role = await this.roleRepo.findOne({ where: { id } });

      if (!role) {
        throw new HttpException('Role not found', HttpStatus.NOT_FOUND);
      }

      // Built-in roles (Owner, Manager, ...) are referenced by key and must
      // keep their names.
      if (role.isSystem) {
        throw new HttpException(
          'Built-in roles cannot be renamed',
          HttpStatus.FORBIDDEN,
        );
      }
      if (!dto?.name || this.isBuiltInRoleName(dto.name)) {
        throw new HttpException(
          'That role name is reserved or empty',
          HttpStatus.BAD_REQUEST,
        );
      }

      // Check for duplicate role name
      const existing = await this.roleRepo.findOne({
        where: { name: dto.name.toLowerCase() },
      });
      if (existing && existing.id !== role.id) {
        throw new HttpException(
          'Role name already in use',
          HttpStatus.CONFLICT,
        );
      }

      role.name = dto.name.toLowerCase();
      await this.roleRepo.save(role);

      return {
        status: HttpStatus.OK,
        message: 'Role updated successfully',
        data: role,
      };
    } catch (error) {
      throw new HttpException(
        error.message || 'Failed to update role',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // approve req
  // Approving a cancel/return request takes the requested units off the
  // order line, lowers the line's total to match, and puts the units back
  // in stock.
  //   - once only: approving the same request again is refused (it used to
  //     take another unit off every time)
  //   - the units the customer asked for, not always 1, capped at what is
  //     still on the line
  //   - not on an order that is already cancelled/returned: that whole order
  //     is already at 0 and back in stock
  //   - everything on the order gone before it shipped: the delivery fee
  //     goes too (see dropFeeIfNothingLeft)
  // Locks: request, then order, then line - a status change locks the order
  // before its lines too, so the two can't deadlock.
  async updateApproveReq(id: number) {
    const requestId = Number(id);
    if (!Number.isInteger(requestId)) {
      throw new NotFoundException('Request not found.');
    }
    this.variantStock.assertReady();
    return this.returnRepo.manager.transaction(async (manager) => {
      const returnRepo = manager.getRepository(this.returnRepo.target);
      // Lock the request, so two clicks at once can't both approve it.
      const [locked] = await manager.query(
        `SELECT id, "cartId", "isApproved", "rejectedAt" FROM "returnORcancel" WHERE id = $1 FOR UPDATE`,
        [requestId],
      );
      if (!locked || !locked.cartId) {
        throw new NotFoundException('Request not found.');
      }
      if (locked.isApproved) {
        throw new HttpException(
          'This request is already approved.',
          HttpStatus.CONFLICT,
        );
      }
      if (locked.rejectedAt) {
        throw new HttpException(
          'This request was rejected, so it can no longer be approved.',
          HttpStatus.CONFLICT,
        );
      }
      const entity = await returnRepo.findOne({ where: { id: requestId } });
      const cartId = Number(locked.cartId);

      // An order line's order never changes, so this unlocked read is safe.
      const [line] = await manager.query(
        `SELECT "historyId" FROM cart WHERE id = $1`,
        [cartId],
      );
      const historyId = line?.historyId ? Number(line.historyId) : null;
      if (historyId) {
        await manager.query(
          `SELECT id FROM "buying-history" WHERE id = $1 FOR UPDATE`,
          [historyId],
        );
        const [order] = await manager.query(
          `SELECT h."cancelDate", h."returnDate", d.name AS "statusName"
             FROM "buying-history" h
             LEFT JOIN "delivery-status" d ON d.id = h."deliveryStatusId"
            WHERE h.id = $1`,
          [historyId],
        );
        if (
          order &&
          (order.cancelDate ||
            order.returnDate ||
            AdminService.isFinalStatusName(order.statusName))
        ) {
          throw new HttpException(
            'This order is already cancelled or returned, so there is nothing left to take off.',
            HttpStatus.CONFLICT,
          );
        }
      }

      const cartRepo = manager.getRepository(this.cartRepo.target);
      await manager.query(`SELECT id FROM cart WHERE id = $1 FOR UPDATE`, [
        cartId,
      ]);
      const cart = await cartRepo.findOne({ where: { id: cartId } });
      if (!cart) {
        throw new NotFoundException('Request not found.');
      }
      const units = Math.min(
        Math.max(0, Math.floor(Number(entity.quantity) || 0)),
        Number(cart.Quantity) || 0,
      );
      if (units < 1) {
        throw new HttpException(
          'Nothing left on this order line to cancel or return.',
          HttpStatus.CONFLICT,
        );
      }

      const { amountRemoved } = await this.takeOffLine(manager, cart, units);
      await this.putBackStock(manager, [{ cartId, units }]);
      const deliveryFeeDropped = historyId
        ? await this.dropFeeIfNothingLeft(manager, historyId)
        : false;

      await returnRepo.update(requestId, {
        isApproved: true,
        unitsRemoved: units,
        amountRemoved,
      });
      const saved = await returnRepo.findOne({ where: { id: requestId } });
      return {
        ...saved,
        // false: an older line the old approval code had already changed, so
        // its total could not be worked out and was left as it was.
        totalUpdated: amountRemoved !== null,
        deliveryFeeDropped,
      };
    });
  }

  // Reject a cancel/return request: the order, its total and the stock stay
  // as they are; the request just stops being pending. Only a pending request
  // can be rejected, and a rejected one can't be approved later (the row lock
  // makes approve and reject at the same moment safe: one of them wins, the
  // other gets 409). Returns { data, audit } for the AuditInterceptor.
  async rejectRequest(id: unknown, note: unknown) {
    const requestId = Number(id);
    if (!Number.isInteger(requestId) || requestId < 1) {
      throw new NotFoundException('Request not found.');
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      throw new BadRequestException('The note must be text.');
    }
    const cleanNote = typeof note === 'string' ? note.trim() : '';
    if (cleanNote.length > 500) {
      throw new BadRequestException('Please keep the note under 500 characters.');
    }
    const data = await this.returnRepo.manager.transaction(async (manager) => {
      const [locked] = await manager.query(
        `SELECT id, "isApproved", "rejectedAt" FROM "returnORcancel" WHERE id = $1 FOR UPDATE`,
        [requestId],
      );
      if (!locked) throw new NotFoundException('Request not found.');
      if (locked.isApproved) {
        throw new HttpException(
          'This request is already approved, so it can no longer be rejected.',
          HttpStatus.CONFLICT,
        );
      }
      if (locked.rejectedAt) {
        throw new HttpException(
          'This request is already rejected.',
          HttpStatus.CONFLICT,
        );
      }
      await manager.query(
        `UPDATE "returnORcancel" SET "rejectedAt" = now(), "rejectNote" = $2 WHERE id = $1`,
        [requestId, cleanNote || null],
      );
      return manager
        .getRepository(this.returnRepo.target)
        .findOne({ where: { id: requestId } });
    });
    return {
      data,
      audit: {
        action: 'returns.reject',
        entity: 'returnORcancel',
        entityId: requestId,
        changes: { note: cleanNote || null },
      },
    };
  }

  // update product (the old edit form: one colour, stock per type x size)
  //
  // Everything in ONE transaction: the product, where it is listed, and its
  // stock. Stock is shared by every type now, so the per-type numbers are
  // turned into one number per size (stockFromLegacyForm). A product with
  // several colours can't be saved from this form - it would lose them.
  // The old picture files are deleted only after the save committed.
  async updateProduct(id: number, updateProductDto: any, filename: any) {
    this.variantStock.assertReady();
    const productId = Number(id);
    const exists = await this.productRepo.findOne({ where: { id: productId } });
    if (!exists) {
      throw new NotFoundException(`Product with ID ${id} not found.`);
    }
    await this.assertNotCombined(productId);
    let entries;
    try {
      entries = parseCatsInfo(updateProductDto.catsInfo);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }

    const fields = {
      ...this.productFields(updateProductDto),
      ...this.discountFields(updateProductDto, exists),
    };
    const ticked =
      updateProductDto.ifStock === true || updateProductDto.ifStock === 'true';

    let newColor: ColorEntity | null | undefined;
    if (updateProductDto.colorCode) {
      newColor = await this.colorRepo.findOne({
        where: { colorCode: updateProductDto.colorCode },
      });
    }

    let thumbImage: string | undefined;
    if (filename) {
      thumbImage = await this.compressImage(filename.filename, 'thumb');
    }

    const oldFiles: string[] = [];
    const saved = await this.productRepo.manager.transaction(async (m) => {
      const product = await m.getRepository(ProductEntity).findOne({
        where: { id: productId },
        relations: ['color'],
      });
      if (!product) {
        throw new NotFoundException(`Product with ID ${id} not found.`);
      }
      const wasInStock = !!product.ifStock;
      const colorId =
        newColor !== undefined ? newColor?.id ?? null : product.color?.id ?? null;

      const totalBefore = await this.variantStock.stockTotal(m, productId);
      await this.saveLegacyStock(m, productId, colorId, entries, false);
      const totalAfter = await this.variantStock.stockTotal(m, productId);

      if (filename) {
        if (product.filename) oldFiles.push(path.join('uploads', product.filename));
        if (product.thumbImage) oldFiles.push(path.join('uploads', product.thumbImage));
        product.filename = filename.filename;
        product.thumbImage = thumbImage;
      }
      Object.assign(product, fields);
      if (newColor !== undefined) product.color = newColor;
      // "In stock" label: never on with 0 stock (see inStockAfterEdit).
      product.ifStock = inStockAfterEdit({
        ticked,
        wasInStock,
        totalBefore,
        totalAfter,
      });
      const result = await m.getRepository(ProductEntity).save(product);
      await this.refreshProductSummary(m, [productId]);
      return result;
    });

    for (const f of oldFiles) {
      if (fs.existsSync(f)) await unlinkAsync(f).catch(() => undefined);
    }
    return saved;
  }

  // The old forms' stock and listings for a ONE-colour product, inside the
  // caller's transaction:
  //   - where it's listed: product_size_category rows = the (type, size)
  //     pairs sent;
  //   - its stock: one variant per size on its single colour, number from
  //     stockFromLegacyForm; sizes no longer sent are retired;
  //   - prices per size already set are kept.
  // Lock order: variants, then stock rows (deriveStockRows), then the
  // product row (saved by the caller afterwards) - same as checkout.
  private async saveLegacyStock(
    m: EntityManager,
    productId: number,
    colorId: number | null,
    entries: ReturnType<typeof parseCatsInfo>,
    isNew: boolean,
  ) {
    await this.assertCatalogIds(
      m,
      entries.map((e) => e.categoryId),
      entries.map((e) => e.sizeId),
    );
    // No types at all is allowed (as before): the product then has no
    // stock and isn't listed anywhere, so it can't be ordered.
    // Stock still only in the old rows (product added straight into the
    // database)? Convert it first, so "today's stock" below is the shared one.
    await this.variantStock.ensureShared(m, productId);
    await m.query(
      `SELECT id FROM product_variant WHERE "productId" = $1 ORDER BY id FOR UPDATE`,
      [productId],
    );
    const colours = await m.query(
      `SELECT id FROM product_color WHERE "productId" = $1 AND NOT retired ORDER BY "sortOrder", id`,
      [productId],
    );
    if (colours.length > 1) {
      throw new HttpException(
        'This product has several colours. Edit it on the new product page, which shows every colour.',
        HttpStatus.CONFLICT,
      );
    }
    let colorRowId: number;
    if (colours.length) {
      colorRowId = Number(colours[0].id);
      await m.query(
        `UPDATE product_color SET "colorId" = $1, "updatedAt" = now() WHERE id = $2`,
        [colorId, colorRowId],
      );
    } else {
      const [row] = await m.query(
        `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 0) RETURNING id`,
        [productId, colorId],
      );
      colorRowId = Number(row.id);
    }

    const existing = (
      await this.variantStock.variantsOfProducts(m, [productId], {
        includeRetired: true,
      })
    ).filter((v) => v.productColorId === colorRowId);
    const current = new Map<number | null, number>();
    for (const v of existing) if (!v.retired) current.set(v.sizeId, v.stock);

    const result = stockFromLegacyForm(entries, isNew ? null : current);
    if (result.conflicts.length) {
      const names = await this.sizeNames(result.conflicts.map((c) => c.sizeId));
      throw new BadRequestException(
        `Stock is now shared by every product type. Enter one number for ${result.conflicts
          .map((c) => `size ${names.get(c.sizeId) ?? '(none)'} (you entered ${c.values.join(' and ')})`)
          .join(', ')} in every type.`,
      );
    }

    const priceOf = new Map(existing.map((v) => [v.sizeId, v.priceOverride]));
    const wanted: WantedVariant[] = [...result.stock.entries()].map(
      ([sizeId, stock]) => ({
        productColorId: colorRowId,
        sizeId,
        stock,
        priceOverride: priceOf.get(sizeId) ?? null,
      }),
    );
    await this.applyVariantPlan(m, productId, existing, wanted);

    // Where the product is listed. Nothing references these rows by id
    // (orders and stock use the variant), so replace them.
    await m.query(`DELETE FROM product_size_category WHERE "productId" = $1`, [
      productId,
    ]);
    for (const o of result.offered) {
      await m.query(
        `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity)
         VALUES ($1, $2, $3, 0)`,
        [productId, o.categoryId, o.sizeId],
      );
    }
    await this.variantStock.deriveStockRows(m, [productId]);
  }

  // Applies planVariantChanges. Variants must already be locked.
  private async applyVariantPlan(
    m: EntityManager,
    productId: number,
    existing: {
      id: number;
      productColorId: number;
      sizeId: number | null;
      stock: number;
      retired: boolean;
      priceOverride: number | null;
    }[],
    wanted: WantedVariant[],
  ) {
    let changes;
    try {
      changes = planVariantChanges(existing, wanted);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    // Retire first, so a revived/created row never meets a stale one.
    for (const c of changes) {
      if (c.kind === 'retire') {
        await m.query(
          `UPDATE product_variant SET retired = true, stock = 0, "updatedAt" = now() WHERE id = $1`,
          [c.id],
        );
      }
    }
    for (const c of changes) {
      if (c.kind === 'create') {
        await m.query(
          `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock, "priceOverride")
           VALUES ($1, $2, $3, $4, $5)`,
          [productId, c.productColorId, c.sizeId, c.stock, c.priceOverride],
        );
      } else if (c.kind === 'update') {
        const sets = [`retired = false`, `"priceOverride" = $2`, `"updatedAt" = now()`];
        const params: any[] = [c.id, c.priceOverride];
        if (c.stock !== undefined) {
          params.push(c.stock);
          sets.push(
            c.relative
              ? `stock = GREATEST(0, stock + $${params.length})`
              : `stock = $${params.length}`,
          );
        }
        await m.query(
          `UPDATE product_variant SET ${sets.join(', ')} WHERE id = $1`,
          params,
        );
      }
    }
  }

  // 400 instead of a database error for an unknown type or size id.
  private async assertCatalogIds(
    m: EntityManager,
    categoryIds: number[],
    sizeIds: (number | null)[],
  ) {
    const cats = [...new Set(categoryIds.filter((x) => x != null))];
    if (cats.length) {
      const found = await m.query(
        `SELECT id FROM "sub-sub-category" WHERE id = ANY($1::int[])`,
        [cats],
      );
      if (found.length !== cats.length) {
        throw new BadRequestException('One of the product types no longer exists. Reload the page.');
      }
    }
    const sizes = [...new Set(sizeIds.filter((x) => x != null))];
    if (sizes.length) {
      const found = await m.query(`SELECT id FROM size WHERE id = ANY($1::int[])`, [
        sizes,
      ]);
      if (found.length !== sizes.length) {
        throw new BadRequestException('One of the sizes no longer exists. Reload the page.');
      }
    }
  }

  private async sizeNames(ids: (number | null)[]) {
    const real = ids.filter((x) => x != null);
    const rows = real.length
      ? await this.productRepo.manager.query(
          `SELECT id, name FROM size WHERE id = ANY($1::int[])`,
          [real],
        )
      : [];
    return new Map<number | null, string>(
      rows.map((r) => [Number(r.id), r.name] as [number, string]),
    );
  }

  // Only the product's own columns may come from a product form.
  private productFields(dto: any): Record<string, any> {
    const allowed = [
      'name',
      'serialNo',
      'note',
      'purchaseDate',
      'vatPercentage',
      // discountPercentage and its window: discountFields (checked)
      'buyingPrice',
      'sellingPrice',
      'tags',
      'description',
      'longDescription',
      'publishable',
      'ageBadge',
      'displayPriority',
    ];
    const fields: Record<string, any> = {};
    for (const k of allowed) {
      if (dto?.[k] !== undefined) fields[k] = dto[k];
    }
    if (fields.publishable !== undefined) {
      fields.publishable =
        fields.publishable === true || fields.publishable === 'true';
    }
    if (fields.ageBadge !== undefined) fields.ageBadge = parseAgeBadge(fields.ageBadge);
    if (fields.displayPriority !== undefined) {
      fields.displayPriority = parseDisplayPriority(fields.displayPriority);
    }
    return fields;
  }

  /**
   * The product's OWN discount and its window from a product form
   * (docs/DISCOUNTS.md), checked by parseDiscountInput. A form that sends
   * no dates (the old forms) keeps the stored window; one that sends none
   * of the three changes nothing ({}). `existing`: the stored product, null
   * when creating. 400 on bad input.
   */
  private discountFields(
    dto: any,
    existing: { discountPercentage?: number; discountStartsAt?: Date | null; discountEndsAt?: Date | null } | null,
  ): Record<string, any> {
    const sent = (k: string) => dto?.[k] !== undefined;
    if (!sent('discountPercentage') && !sent('discountStartsAt') && !sent('discountEndsAt')) {
      return {};
    }
    // multipart forms send text: '' and 'null' mean "no date"
    const dateIn = (k: string, stored: Date | null | undefined) => {
      if (!sent(k)) return stored ? new Date(stored).toISOString() : null;
      const v = dto[k];
      return v === null || v === '' || v === 'null' ? null : v;
    };
    try {
      const d = parseDiscountInput(
        {
          percent: sent('discountPercentage') ? dto.discountPercentage : existing?.discountPercentage ?? 0,
          startsAt: dateIn('discountStartsAt', existing?.discountStartsAt),
          endsAt: dateIn('discountEndsAt', existing?.discountEndsAt),
        },
        Date.now(),
        { startsAt: existing?.discountStartsAt ?? null, endsAt: existing?.discountEndsAt ?? null },
      );
      return {
        discountPercentage: d.percent,
        discountStartsAt: d.startsAt,
        discountEndsAt: d.endsAt,
      };
    } catch (e) {
      if (e instanceof DiscountInputError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /**
   * The product rows' list summary (colour count and ids, price range; see
   * src/Variants/product-summary.ts). Call at the END of a transaction that
   * changed colours, size prices or the selling price (it writes the
   * product row: lock order as everywhere).
   */
  async refreshProductSummary(m: EntityManager, productIds: number[]) {
    await refreshProductSummaries(m, productIds);
  }

  /* ------------------------------------------------------------------ */
  /* The new product form (phase 4): every colour and size in one form.  */
  /* Old forms keep working through createNewProduct / updateProduct.    */
  /* ------------------------------------------------------------------ */

  // parseVariantForm with the size names in its messages; 400 on errors.
  private async readVariantForm(raw: unknown): Promise<VariantForm> {
    try {
      return parseVariantForm(raw);
    } catch (e) {
      if (!(e instanceof FormError)) throw e;
      const ids = [...e.message.matchAll(/\{size\}#(\d+)/g)].map((x) => Number(x[1]));
      const names = await this.sizeNames(ids);
      throw new BadRequestException(
        e.message.replace(/\{size\}#(\d+)/g, (_, id) => names.get(Number(id)) ?? '?'),
      );
    }
  }

  async createProductWithVariants(dto: any, filename: string) {
    this.variantStock.assertReady();
    const form = await this.readVariantForm(dto?.variants);
    const fields = { ...this.productFields(dto), ...this.discountFields(dto, null) };
    for (const [k, label] of [
      ['name', 'Name'],
      ['serialNo', 'Serial number'],
      ['description', 'Description'],
    ]) {
      if (!String(fields[k] ?? '').trim()) {
        throw new BadRequestException(`${label} is required.`);
      }
    }
    const thumbImage = await this.compressImage(filename, 'thumb');

    const id = await this.productRepo.manager.transaction(async (m) => {
      const repo = m.getRepository(ProductEntity);
      // Same public id as the old form: name slug + next id.
      const [last] = await repo.find({ order: { id: 'DESC' }, take: 1 });
      const slug = String(fields.name)
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9\-]/g, '');
      const saved = await repo.save(
        repo.create({
          ...fields,
          filename,
          thumbImage,
          productId: `${slug}-${last ? last.id + 1 : 1}`,
          ifStock: false,
        } as Partial<ProductEntity>),
      );
      const productId = (saved as any).id as number;
      await this.saveVariantForm(m, productId, form, true);
      // "In stock" on when it has stock (as the old form).
      const total = await this.variantStock.stockTotal(m, productId);
      if (total > 0) {
        await m.query(`UPDATE product SET "ifStock" = true WHERE id = $1`, [productId]);
      }
      await this.refreshProductSummary(m, [productId]);
      return productId;
    });
    return this.productWithVariantsById(id);
  }

  async updateProductWithVariants(id: number, dto: any, file?: Express.Multer.File) {
    this.variantStock.assertReady();
    const productId = Number(id);
    const exists = await this.productRepo.findOne({ where: { id: productId } });
    if (!exists) throw new NotFoundException(`Product with ID ${id} not found.`);
    await this.assertNotCombined(productId);
    const form = await this.readVariantForm(dto?.variants);
    const fields = { ...this.productFields(dto), ...this.discountFields(dto, exists) };
    const ticked = dto?.ifStock === true || dto?.ifStock === 'true';
    const thumbImage = file ? await this.compressImage(file.filename, 'thumb') : undefined;

    const oldFiles: string[] = [];
    await this.productRepo.manager.transaction(async (m) => {
      const repo = m.getRepository(ProductEntity);
      const product = await repo.findOne({ where: { id: productId } });
      if (!product) throw new NotFoundException(`Product with ID ${id} not found.`);
      const wasInStock = !!product.ifStock;
      const totalBefore = await this.variantStock.stockTotal(m, productId);
      const firstColorId = await this.saveVariantForm(m, productId, form, false);
      const totalAfter = await this.variantStock.stockTotal(m, productId);
      if (file) {
        if (product.filename) oldFiles.push(path.join('uploads', product.filename));
        if (product.thumbImage) oldFiles.push(path.join('uploads', product.thumbImage));
        product.filename = file.filename;
        product.thumbImage = thumbImage;
      }
      Object.assign(product, fields);
      // product.color = the first colour (saveVariantForm wrote it too).
      product.color = (firstColorId === null ? null : { id: firstColorId }) as any;
      product.ifStock = inStockAfterEdit({ ticked, wasInStock, totalBefore, totalAfter });
      await repo.save(product);
      await this.refreshProductSummary(m, [productId]);
    });
    for (const f of oldFiles) {
      if (fs.existsSync(f)) await unlinkAsync(f).catch(() => undefined);
    }
    return this.productWithVariantsById(productId);
  }

  /**
   * Save the form's colours, sizes, prices and listings, inside the
   * caller's transaction. A colour or size left out is RETIRED (its
   * variants stay for the order lines that point at them), a colour or
   * size that comes back is revived. Returns the first colour's colorId.
   * Lock order as everywhere: variants, then stock rows, then product.
   */
  private async saveVariantForm(
    m: EntityManager,
    productId: number,
    form: VariantForm,
    isNew: boolean,
  ): Promise<number | null> {
    await this.assertCatalogIds(
      m,
      form.types.map((t) => t.categoryId),
      sizeIdsOf(form),
    );
    const colorIds = [
      ...new Set(form.colours.map((c) => c.colorId).filter((c) => c !== null)),
    ];
    if (colorIds.length) {
      const found = await m.query(`SELECT id FROM colors WHERE id = ANY($1::int[])`, [
        colorIds,
      ]);
      if (found.length !== colorIds.length) {
        throw new BadRequestException('One of the colours no longer exists. Reload the page.');
      }
    }
    if (!isNew) await this.variantStock.ensureShared(m, productId);
    await m.query(
      `SELECT id FROM product_variant WHERE "productId" = $1 ORDER BY id FOR UPDATE`,
      [productId],
    );
    const rows: { id: number; colorId: number | null }[] = (
      await m.query(
        `SELECT id, "colorId" FROM product_color WHERE "productId" = $1 ORDER BY id FOR UPDATE`,
        [productId],
      )
    ).map((r) => ({
      id: Number(r.id),
      colorId: r.colorId == null ? null : Number(r.colorId),
    }));

    // Which colour row each form colour is: its id, else a row (also a
    // retired one) with the same colour, else a new row.
    const claimed = new Set<number>();
    for (const c of form.colours) {
      if (c.id === undefined) continue;
      if (!rows.some((r) => r.id === c.id)) {
        throw new BadRequestException(
          'The colours of this product were changed meanwhile. Reload the page.',
        );
      }
      claimed.add(c.id);
    }
    const rowIds: number[] = [];
    for (const [i, c] of form.colours.entries()) {
      let rowId = c.id;
      if (rowId === undefined) {
        const reuse = rows.find((r) => !claimed.has(r.id) && r.colorId === c.colorId);
        if (reuse) {
          rowId = reuse.id;
        } else {
          const [row] = await m.query(
            `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, $3) RETURNING id`,
            [productId, c.colorId, i],
          );
          rowId = Number(row.id);
        }
        claimed.add(rowId);
      }
      await m.query(
        `UPDATE product_color SET "colorId" = $2, "sortOrder" = $3, retired = false, "updatedAt" = now()
          WHERE id = $1`,
        [rowId, c.colorId, i],
      );
      rowIds.push(rowId);
    }
    for (const r of rows) {
      if (!claimed.has(r.id)) {
        await m.query(
          `UPDATE product_color SET retired = true, "updatedAt" = now() WHERE id = $1 AND NOT retired`,
          [r.id],
        );
      }
    }

    // Variants: exactly the form's colour x size pairs; one price per size.
    const existing = await this.variantStock.variantsOfProducts(m, [productId], {
      includeRetired: true,
    });
    const wanted: WantedVariant[] = form.colours.flatMap((c, i) =>
      c.sizes.map((s) => ({
        productColorId: rowIds[i],
        sizeId: s.sizeId,
        stock: s.stock,
        ...(!isNew && s.stockBefore !== undefined ? { stockBefore: s.stockBefore } : {}),
        priceOverride: form.sizePrices.get(s.sizeId) ?? null,
      })),
    );
    await this.applyVariantPlan(m, productId, existing, wanted);

    // Where it's listed.
    await m.query(`DELETE FROM product_size_category WHERE "productId" = $1`, [productId]);
    for (const t of form.types) {
      for (const sizeId of t.sizeIds) {
        await m.query(
          `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity)
           VALUES ($1, $2, $3, 0)`,
          [productId, t.categoryId, sizeId],
        );
      }
    }
    await this.variantStock.deriveStockRows(m, [productId]);
    const first = form.colours[0].colorId;
    await m.query(`UPDATE product SET "colorId" = $2 WHERE id = $1`, [productId, first]);
    return first;
  }

  /**
   * Colours, sizes, stock, prices and per-colour pictures of products, for
   * the storefront and the admin form (retired colours and sizes left out).
   * `price` is the size's own price, null = the product's selling price;
   * `priceFrom`/`priceTo` are the base prices (before discount and VAT).
   */
  async variantInfoOf(productIds: number[]) {
    const ids = [...new Set(productIds.map(Number))].filter(Number.isInteger);
    const out = new Map<number, any>();
    if (!ids.length) return out;
    const m = this.productRepo.manager;
    const colours = await m.query(
      `SELECT pc.id, pc."productId", pc."colorId", pc."sortOrder", c.name, c."colorCode"
         FROM product_color pc LEFT JOIN colors c ON c.id = pc."colorId"
        WHERE pc."productId" = ANY($1::int[]) AND NOT pc.retired
        ORDER BY pc."productId", pc."sortOrder", pc.id`,
      [ids],
    );
    const variants = await m.query(
      `SELECT v.id, v."productId", v."productColorId", v."sizeId", s.name AS size,
              v.stock, v."priceOverride", p."sellingPrice"
         FROM product_variant v
         JOIN product p ON p.id = v."productId"
         LEFT JOIN size s ON s.id = v."sizeId"
        WHERE v."productId" = ANY($1::int[]) AND v."categoryId" IS NULL AND NOT v.retired
        ORDER BY v."sizeId" NULLS FIRST, v.id`,
      [ids],
    );
    const pictures = await m.query(
      `SELECT id, "productId", "productColorId", filename, thumb, "sortOrder"
         FROM "product-pictures"
        WHERE "productId" = ANY($1::int[]) AND "productColorId" IS NOT NULL
        ORDER BY "sortOrder", id`,
      [ids],
    );
    for (const id of ids) {
      out.set(id, { colours: [], sizePrices: [], priceFrom: null, priceTo: null });
    }
    const colourById = new Map<number, any>();
    for (const c of colours) {
      const entry = {
        id: Number(c.id),
        colorId: c.colorId == null ? null : Number(c.colorId),
        name: c.name ?? null,
        colorCode: c.colorCode ?? null,
        sortOrder: Number(c.sortOrder),
        pictures: [],
        sizes: [],
      };
      colourById.set(entry.id, entry);
      out.get(Number(c.productId)).colours.push(entry);
    }
    for (const p of pictures) {
      colourById.get(Number(p.productColorId))?.pictures.push({
        id: Number(p.id),
        filename: p.filename,
        thumb: p.thumb,
        sortOrder: Number(p.sortOrder),
      });
    }
    for (const v of variants) {
      const colour = colourById.get(Number(v.productColorId));
      if (!colour) continue;
      const price = v.priceOverride == null ? null : Number(v.priceOverride);
      colour.sizes.push({
        variantId: Number(v.id),
        sizeId: v.sizeId == null ? null : Number(v.sizeId),
        size: v.size ?? null,
        stock: Number(v.stock) || 0,
        price,
      });
      const info = out.get(Number(v.productId));
      const sizeId = v.sizeId == null ? null : Number(v.sizeId);
      if (!info.sizePrices.some((x) => x.sizeId === sizeId)) {
        info.sizePrices.push({ sizeId, size: v.size ?? null, price });
      }
      const base = basePriceOf(Number(v.sellingPrice) || 0, price);
      info.priceFrom = info.priceFrom === null ? base : Math.min(info.priceFrom, base);
      info.priceTo = info.priceTo === null ? base : Math.max(info.priceTo, base);
    }
    return out;
  }

  /** get-product-by-id: the product as before, plus its colours and sizes. */
  async getProductDetails(slug: string) {
    const product = await this.getProductById(slug);
    if (!product) return product;
    if (product.mergedIntoId != null) {
      // Combined into another product: the page redirects there (follows a
      // chain, in case the main product was combined later too).
      let target = null;
      let id = Number(product.mergedIntoId);
      for (let hops = 0; hops < 10 && id; hops++) {
        const [row] = await this.productRepo.manager.query(
          `SELECT id, "productId" AS slug, name, "mergedIntoId" FROM product WHERE id = $1`,
          [id],
        );
        if (!row) break;
        target = row;
        id = row.mergedIntoId == null ? 0 : Number(row.mergedIntoId);
      }
      return Object.assign(product, {
        mergedInto: target && target.mergedIntoId == null
          ? { id: Number(target.id), slug: target.slug, name: target.name }
          : null,
      });
    }
    const info = (await this.variantInfoOf([product.id])).get(product.id);
    // productPictures stays the product's own photos (shown for every
    // colour without photos of its own); colour photos are in colours[].
    const colourPics = new Set(
      (
        await this.productRepo.manager.query(
          `SELECT id FROM "product-pictures" WHERE "productId" = $1 AND "productColorId" IS NOT NULL`,
          [product.id],
        )
      ).map((r) => Number(r.id)),
    );
    if (colourPics.size && Array.isArray(product.productPictures)) {
      product.productPictures = product.productPictures.filter(
        (p) => !colourPics.has(Number(p.id)),
      );
    }
    return Object.assign(product, info);
  }

  private async productWithVariantsById(id: number) {
    const product = await this.productRepo.findOne({
      where: { id },
      relations: ['color', 'productPictures'],
    });
    if (!product) return product;
    return Object.assign(product, (await this.variantInfoOf([id])).get(id));
  }

  /** Photos for one colour of a product (null = the product's own). */
  async addProductPicturesFor(
    productId: number,
    productColorId: number | null,
    filenames: string[],
  ) {
    const product = await this.productRepo.findOne({ where: { id: productId } });
    if (!product) throw new NotFoundException('Product not found.');
    await this.assertNotCombined(productId);
    if (productColorId !== null) {
      const [row] = await this.productRepo.manager.query(
        `SELECT id FROM product_color WHERE id = $1 AND "productId" = $2 AND NOT retired`,
        [productColorId, productId],
      );
      if (!row) throw new BadRequestException('That colour is not part of this product. Reload the page.');
    }
    const [{ next }] = await this.productRepo.manager.query(
      `SELECT COALESCE(MAX("sortOrder") + 1, 0)::int AS next FROM "product-pictures"
        WHERE "productId" = $1 AND "productColorId" IS NOT DISTINCT FROM $2::int`,
      [productId, productColorId],
    );
    const saved = [];
    for (const [i, filename] of filenames.entries()) {
      const pic = this.productPicRepo.create({
        filename,
        product,
        productColor: productColorId === null ? null : ({ id: productColorId } as any),
        sortOrder: Number(next) + i,
        thumb: await this.compressImage(filename, 'side-thumb'),
      });
      saved.push(await this.productPicRepo.save(pic));
    }
    return saved.map((p) => ({
      id: p.id,
      filename: p.filename,
      thumb: p.thumb,
      sortOrder: p.sortOrder,
      productColorId,
    }));
  }

  async deleteProductPicture(productId: number, pictureId: number) {
    const [pic] = await this.productRepo.manager.query(
      `SELECT id, filename, thumb FROM "product-pictures" WHERE id = $1 AND "productId" = $2`,
      [pictureId, productId],
    );
    if (!pic) throw new NotFoundException('Picture not found.');
    await this.productPicRepo.delete(pictureId);
    for (const f of [pic.filename, pic.thumb]) {
      const p = f ? path.join('uploads', f) : null;
      if (p && fs.existsSync(p)) await unlinkAsync(p).catch(() => undefined);
    }
    return { deleted: pictureId };
  }

  // shuffle category serial
  async shuffleCategorySerial(categoryDto: { id: number; serial: number }[]) {
    const updatePromises = categoryDto.map(async (cat) => {
      await this.categoryRepo.update(cat.id, { serial: cat.serial });
    });

    await Promise.all(updatePromises);
    return { message: 'Category serials updated successfully' };
  }

  // The timeline's step names and the `delivery-status` rows don't match
  // one-for-one ("Processing" vs "Processed", "Pending" vs "Order Placed",
  // "Returned" vs "Product Returned"), so match on a normalized name plus
  // these aliases rather than the raw string - an unmatched name silently
  // leaves the order's status untouched, which is how a rename would
  // otherwise turn into a wrong status rather than an obvious failure.
  //
  // "Out for Delivery" deliberately resolves to nothing: it's a real step
  // with its own date column but has no status row of its own.
  private static readonly DELIVERY_STATUS_ALIASES: Record<string, string[]> = {
    'order placed': ['pending', 'order placed'],
    'order received': ['order received', 'received'],
    processed: ['processing', 'processed'],
    'ready to ship': ['ready to ship'],
    'dropped off': ['dropped off'],
    delivered: ['delivered'],
    cancelled: ['cancelled', 'canceled'],
    'product returned': ['returned', 'product returned'],
  };

  private async resolveDeliveryStatusByName(name?: string) {
    const normalize = (value: string) =>
      String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ');

    const wanted = normalize(name);
    if (!wanted) return null;

    const statuses = await this.deliveryStatusRepo.find();

    return (
      statuses.find((status) => normalize(status.name) === wanted) ||
      statuses.find((status) =>
        (
          AdminService.DELIVERY_STATUS_ALIASES[normalize(status.name)] || []
        ).includes(wanted),
      ) ||
      null
    );
  }

  // update buying history / order status
  // Admin-only. Access is enforced by the route's JWT + admin guard - this
  // used to trust a bare ?email= query param on an unguarded route, so
  // anyone who knew an admin's email could change any order's status.
  private static isFinalStatusName(name?: string) {
    const n = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ');
    return ['cancelled', 'canceled', 'returned', 'product returned'].includes(
      n,
    );
  }

  // Cancelled and Returned are final: the stock has gone back, so the order
  // can't move on to another status (the admin timeline already blocks this).
  async updateBuyingHistoryStatusByToken(token: string, updates: any) {
    return this.buyingHistoryRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(this.buyingHistoryRepo.target);
      const found = await repo.findOne({
        where: { trackingToken: token },
        select: { id: true },
      });
      if (!found) {
        throw new NotFoundException(`Buying history not found.`);
      }
      // Lock the order, so two status changes at once run one after another.
      await manager.query(
        `SELECT id FROM "buying-history" WHERE id = $1 FOR UPDATE`,
        [found.id],
      );
      const history = await repo.findOne({
        where: { id: found.id },
        relations: ['deliveryStatus'],
      });

      if (
        history.cancelDate ||
        history.returnDate ||
        AdminService.isFinalStatusName(history.deliveryStatus?.name)
      ) {
        throw new HttpException(
          'This order is already cancelled or returned, so its status cannot change.',
          HttpStatus.CONFLICT,
        );
      }

      const saved = await this.applyStatusUpdate(history, updates, repo);
      if (
        saved.cancelDate ||
        saved.returnDate ||
        AdminService.isFinalStatusName(saved.deliveryStatus?.name)
      ) {
        // Inside the transaction: if stock can't be changed right now, the
        // status change rolls back too.
        this.variantStock.assertReady();
        await this.putBackWholeOrder(manager, saved.id);
        // putBackWholeOrder locked every line, so these updates are safe.
        await this.clearWholeOrder(manager, saved.id);
        const [fee] = await manager.query(
          `SELECT "deliveryFee", "orderedDeliveryFee" FROM "buying-history" WHERE id = $1`,
          [saved.id],
        );
        saved.deliveryFee = Number(fee?.deliveryFee) || 0;
        saved.orderedDeliveryFee =
          fee?.orderedDeliveryFee === null || fee?.orderedDeliveryFee === undefined
            ? null
            : Number(fee.orderedDeliveryFee);
      }
      return saved;
    });
  }

  private async applyStatusUpdate(history, updates: any, repo) {

    // Resolve the status the caller actually asked for, by name.
    //
    // This used to be `history.deliveryStatus.id += 1` per click, which was
    // wrong twice over. The timeline has SEVEN forward steps but
    // `delivery-status` only has SIX forward rows - "Out for Delivery" has
    // no row of its own - so from "Dropped off" (5) onward every click was
    // off by one: "Out for Delivery" landed on 6 (Delivered) and "Delivered"
    // landed on 7 (CANCELLED), silently marking fully-delivered orders as
    // cancelled with no cancelDate. It also mutated the primary key of the
    // shared lookup row itself rather than repointing this order at a
    // different one.
    const targetStatusName = updates.cancelDate
      ? 'Cancelled'
      : updates.returnDate
        ? 'Returned'
        : updates.statusName;

    const resolvedStatus = await this.resolveDeliveryStatusByName(
      targetStatusName,
    );

    // A step with no row of its own ("Out for Delivery") still records its
    // own date column - the timeline is driven by those dates - but must
    // leave the coarser deliveryStatus alone instead of bumping it onto
    // whatever id happens to come next.
    if (resolvedStatus) {
      history.deliveryStatus = resolvedStatus;
    }

    // dateKey/statusName are request metadata, not columns - don't copy them
    // onto the entity.
    const columnUpdates = { ...updates };
    delete columnUpdates.dateKey;
    delete columnUpdates.statusName;
    // Not the order's identity or its lines.
    delete columnUpdates.id;
    delete columnUpdates.trackingToken;
    delete columnUpdates.carts;
    Object.assign(history, columnUpdates);

    return repo.save(history);
  }

  // delete product by id
  // Authorisation is the route's products:delete permission - this used to
  // re-check users.role == 'admin', which would refuse any non-Owner staff
  // member who has been granted products:delete.
  async deleteProductById(id: number) {
    try {
      await this.viewRepo.delete({ product: { id } });

      await this.wishRepo.delete({ product: { id } });

      await this.cartRepo.delete({ product: { id } });

      await this.productPicRepo.delete({ product: { id } });

      await this.productSizeCategoryRepo.delete({ product: { id } });

      const deleted = await this.productRepo.delete(id);

      return deleted;
    } catch (error) {
      console.error('Error deleting product:', error);
    }
  }

  // delete role by id
  async deleteRoleById(id: number) {
    try {
      const role = await this.roleRepo.findOne({ where: { id } });

      if (!role) {
        throw new HttpException('Role not found', HttpStatus.NOT_FOUND);
      }

      if (role.isSystem) {
        throw new HttpException(
          'Built-in roles cannot be deleted',
          HttpStatus.FORBIDDEN,
        );
      }

      const assigned = await this.userRepo.count({
        where: { staffRoleId: role.id },
      });
      if (assigned > 0) {
        throw new HttpException(
          `Role is assigned to ${assigned} staff member(s) - reassign them first`,
          HttpStatus.CONFLICT,
        );
      }

      await this.roleRepo.remove(role);

      return { status: HttpStatus.OK, message: 'Role deleted successfully' };
    } catch (error) {
      console.error('Error deleting role:', error);
      throw new HttpException(
        error.message || 'Internal Server Error',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // delete product type by id
  async deleteProductTypeById(id: number) {
    try {
      const productType = await this.subSubCategoryRepo.findOneBy({ id });

      if (!productType) {
        throw new NotFoundException(`Product type with ID ${id} not found.`);
      }

      const deleted = this.subSubCategoryRepo.delete(productType.id);

      return deleted;
    } catch (error) {
      console.error('Error deleting product type:', error);
    }
  }

  // delete category by id
  async deleteCategoryById(id: number) {
    try {
      const cat = await this.categoryRepo.findOneBy({ id });

      if (!cat) {
        throw new NotFoundException(`Category with ID ${id} not found.`);
      }

      const deleted = this.categoryRepo.delete(cat.id);

      return deleted;
    } catch (error) {
      console.error('Error deleting product type:', error);
    }
  }

  // delete sub category type by id
  async deleteSubCategoryById(id: number) {
    try {
      const cat = await this.subCategoryRepo.findOneBy({ id });

      if (!cat) {
        throw new NotFoundException(`Category with ID ${id} not found.`);
      }

      const deleted = this.subCategoryRepo.delete(cat.id);

      return deleted;
    } catch (error) {
      console.error('Error deleting sub category:', error);
    }
  }


  // remove wish list item
  async removeWish(wishId) {
    try {
      const wish = await this.wishRepo.findOne({ where: { id: wishId } });


      if (!wish) {
        throw new NotFoundException(`Wish not found.`);
      }

      const deleted = this.wishRepo.delete(wish);

      return deleted;
    } catch (error) {
      console.error('Error deleting size:', error);
    }
  }

  // (New series: src/Admin/menu/menu.service.ts createSeries.)

  // create new payment method. Only the name is taken from the request; the
  // checkout details (instructions, number, online or not) are set on the
  // Payment methods page, so a new method starts hidden from online payment.
  // configuredAt is set now so the one-time startup fill of the old
  // hard-coded details never applies to it (a new "bKash Personal" must not
  // inherit the merchant number).
  async createPaymentMethod(myDto) {
    const name = typeof myDto?.name === 'string' ? myDto.name.trim() : '';
    if (!name || name.length > 60) {
      throw new BadRequestException('Payment method name must be 1-60 characters.');
    }
    const newPaymentMethod = this.paymentMethodRepo.create({
      name,
      configuredAt: new Date(),
    });
    return this.paymentMethodRepo.save(newPaymentMethod);
  }

  // increase product view
  async increaseProductView(productId: number, email: string) {
    let customer = await this.getUserByEmail(email);

    if (!customer) {
      customer = await this.userRepo.save({ email: email });
    }

    // Find the existing view record for the user and product
    const existingView = await this.viewRepo.findOne({
      where: { product: { id: productId }, user: { id: customer.id } },
    });

    // Update or create the view record
    if (existingView) {
      existingView.count += 1;
      await this.viewRepo.save(existingView);
    } else {
      const newView = this.viewRepo.create({
        product: { id: productId },
        user: { id: customer.id },
        count: 1,
      });
      await this.viewRepo.save(newView);
    }

    // Update the total views for the product
    await this.updateProductTotalViews(productId);
  }

  // update product views
  private async updateProductTotalViews(productId: number) {
    const product = await this.productRepo.findOne({
      where: { id: productId },
    });

    if (!product) {
      throw new Error('Product not found');
    }

    // Increment the total views count
    product.totalViews += 1;

    // Save the updated product
    return await this.productRepo.save(product);
  }

  // create new coupon
  async createNewCoupon(myDto) {
    const newCoupon = this.couponRepo.create({ ...myDto });
    return this.couponRepo.save(newCoupon);
  }


  // create new sub-category (a category, inside a series). The series is
  // chosen by id: two series can share a name ("Adults" for men and for
  // women), so a name could pick the wrong one. (categoryName: older pages.)
  async createNewSubCategory(myDto) {
    const name = typeof myDto?.name === 'string' ? myDto.name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > 60) {
      throw new BadRequestException('Category name must be 1-60 characters.');
    }
    const series =
      myDto?.categoryId != null
        ? await this.categoryRepo.findOneBy({ id: Number(myDto.categoryId) || 0 })
        : await this.getCategoryByName(myDto?.categoryName);
    if (!series) throw new NotFoundException('That series no longer exists.');
    const newCategory = this.subCategoryRepo.create({ name, category: series });
    return this.subCategoryRepo.save(newCategory);
  }

  // create new sub-sub-category
  async createNewSubSubCategory(myDto) {
    const category = await this.getSubCategoryById(myDto.categoryId);
    myDto.category = category;
    const newCategory = this.subSubCategoryRepo.create({ ...myDto });
    return this.subSubCategoryRepo.save(newCategory);
  }

  // Confirm or cancel order
  //
  // cartId is a plain auto-increment integer - without proof of ownership
  // anyone could file a return/cancellation against any other customer's
  // cart just by guessing IDs. token + (email or phone) is the same
  // proof-of-ownership required by getBuyingHistoryByToken (phone as a
  // fallback for the same reason - see that method), so we require it here
  // too: every selected cart must belong to a cart whose
  // history.trackingToken matches, plus either customer.email or
  // history.phone_no.
  async confirmReturnOrCancellation(
    selectedProducts,
    reason: string,
    token: string,
    email?: string,
    phone?: string,
  ) {
    if (!token || (!email && !phone)) {
      throw new HttpException(
        'Missing order token or email/phone',
        HttpStatus.FORBIDDEN,
      );
    }

    const ownerWhere = email
      ? [{ customer: { email }, history: { trackingToken: token } }]
      : [{ history: { trackingToken: token, phone_no: phone } }];

    // Check every line first, so a bad one saves none of them.
    const toSave: { cart: CartsEntity; qty: number }[] = [];
    for (const product of Array.isArray(selectedProducts)
      ? selectedProducts
      : []) {
      const cart = await this.cartRepo.findOne({
        where: ownerWhere.map((w) => ({ id: product?.cartId, ...w })),
        relations: { history: { deliveryStatus: true } },
      });
      if (!cart) continue;
      const h = cart.history;
      if (
        h &&
        (h.cancelDate ||
          h.returnDate ||
          AdminService.isFinalStatusName(h.deliveryStatus?.name))
      ) {
        throw new HttpException(
          'This order is already cancelled or returned.',
          HttpStatus.CONFLICT,
        );
      }
      if (!(Number(cart.Quantity) > 0)) {
        throw new HttpException(
          `"${cart.ProductName}" has already been cancelled or returned.`,
          HttpStatus.BAD_REQUEST,
        );
      }
      // Approving puts these units back in stock, so they must be a whole
      // number between 1 and what is on the line (the page's max= is only
      // a hint).
      const qty = Number(product.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > cart.Quantity) {
        throw new HttpException(
          `Please choose between 1 and ${cart.Quantity} of "${cart.ProductName}".`,
          HttpStatus.BAD_REQUEST,
        );
      }
      toSave.push({ cart, qty });
    }

    const createdReturns = [];

    for (const { cart, qty } of toSave) {
      const returnEntity = new ReturnEntity();
      returnEntity.cart = cart;
      returnEntity.reason = reason;
      returnEntity.quantity = qty;
      returnEntity.isApproved = false; // set when an admin approves it
      createdReturns.push(await this.returnRepo.save(returnEntity));
    }

    return {
      success: true,
      createdReturns,
      message: 'Return or cancellation has been processed',
    };
  }

  // Colours, sizes and fabrics are created, renamed and deleted by
  // src/Admin/attributes (checks for duplicates and for products using them).

  // Reassigns every cart (current and past orders) tied to a guest's
  // synthetic email over to the real account they just logged into. Guest
  // carts are created with a random per-browser email (see
  // utils/guestCustomer.js on the frontend) that's never authenticated -
  // this endpoint isn't either, but it's not a meaningful IDOR: guestEmail
  // is a client-generated, effectively unguessable value with no
  // sensitivity of its own (the same trust level the rest of the guest-cart
  // flow already runs on - see createNewCart), and worst case a caller can
  // only pull an arbitrary guest cart into their own account, never anyone
  // else's authenticated one.
  async mergeGuestCart(guestEmail: string, realEmail: string) {
    if (!guestEmail || !realEmail || guestEmail === realEmail) {
      return { success: true, merged: 0 };
    }

    const guestUser = await this.userRepo.findOne({
      where: { email: guestEmail },
    });
    if (!guestUser) {
      return { success: true, merged: 0 };
    }

    const realUser = await this.userRepo.findOne({
      where: { email: realEmail },
    });
    if (!realUser) {
      return { success: true, merged: 0 };
    }

    const result = await this.cartRepo.update(
      { customer: { id: guestUser.id } },
      { customer: realUser },
    );

    return { success: true, merged: result.affected || 0 };
  }

  // customer login
  async customerLogin(myDto) {
    try {
      // Check if there is a customer with the provided email
      const existingCustomer = await this.userRepo.findOne({
        where: { email: myDto.email },
      });

      if (!existingCustomer) {
        const newCustomer = this.createCustomer(myDto);
        return newCustomer;
      }

      return true;
    } catch (error) {
      // Handle authentication errors
      throw new Error('Authentication failed');
    }
  }

  // Run async tasks with a capped concurrency so we don't fire dozens of
  // simultaneous requests at the courier API and trip its rate limit.
  private async mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let nextIndex = 0;

    const workers = Array.from(
      { length: Math.min(limit, items.length) },
      async () => {
        while (nextIndex < items.length) {
          const current = nextIndex++;
          results[current] = await fn(items[current]);
        }
      },
    );

    await Promise.all(workers);
    return results;
  }

  // strip admin/internal-only fields from a cart (+ history + customer) before
  // returning it to a customer-facing endpoint
  private toCustomerCart(cart: CartsEntity) {
    return {
      id: cart.id,
      uniqueId: cart.uniqueId,
      size: cart.size,
      maleSize: cart.maleSize,
      femaleSize: cart.femaleSize,
      Quantity: cart.Quantity,
      ProductName: cart.ProductName,
      // colour bought (null on lines added before colours were saved)
      colorName: cart.colorName ?? null,
      created_at: cart.created_at,
      isBought: cart.isBought,
      totalPrice: cart.totalPrice,
      // As ordered (Quantity/totalPrice drop when items are cancelled or
      // returned). Null on lines ordered before these were saved.
      orderedQuantity: cart.orderedQuantity,
      orderedTotalPrice: cart.orderedTotalPrice,
      // One unit as charged, its price before discount and the discount %,
      // all saved at checkout (null on lines ordered before each was saved).
      unitPrice: cart.unitPrice ?? null,
      regularUnitPrice: cart.regularUnitPrice ?? null,
      discountPercent: cart.discountPercent ?? null,
      category: cart.category,
      product: cart.product,
      coupon: cart.coupon,
      customer: cart.customer && {
        name: cart.customer.name,
        email: cart.customer.email,
        mbl_no: cart.customer.mbl_no,
        address: cart.customer.address,
        city: cart.customer.city,
        region: cart.customer.region,
      },
      history: cart.history && {
        id: cart.history.id,
        trackingToken: cart.history.trackingToken,
        fullName: cart.history.fullName,
        address: cart.history.address,
        region: cart.history.region,
        city: cart.history.city,
        phone_no: cart.history.phone_no,
        deliveryFee: cart.history.deliveryFee,
        orderedDeliveryFee: cart.history.orderedDeliveryFee,
        BuyingDate: cart.history.BuyingDate,
        receivedDate: cart.history.receivedDate,
        processedDate: cart.history.processedDate,
        readyToShipDate: cart.history.readyToShipDate,
        droppedOffDate: cart.history.droppedOffDate,
        outDate: cart.history.outDate,
        deliveredDate: cart.history.deliveredDate,
        cancelDate: cart.history.cancelDate,
        returnDate: cart.history.returnDate,
        PaymentDetails: cart.history.PaymentDetails,
        screenshot: cart.history.screenshot,
        PaymentDone: cart.history.PaymentDone,
        facebookProfile: cart.history.facebookProfile,
        isPickup: cart.history.isPickup,
        pickupCenter: cart.history.pickupCenter,
        deliveryStatus: cart.history.deliveryStatus,
        paymentMethod: cart.history.paymentMethod,
        courierInfo: cart.history.courierInfo,
      },
      returns: cart.returns,
    };
  }

  // access token for Pathao
  private async getPathaoAccessToken() {
    const now = Date.now();
    if (this.accessToken && this.tokenExpiry && now < this.tokenExpiry) {
      return this.accessToken;
    }

    // If a fetch is already in flight, reuse it instead of firing another
    // request — otherwise N concurrent callers trigger N token requests
    // and Pathao rate-limits the issue-token endpoint.
    if (this.tokenFetchPromise) {
      return this.tokenFetchPromise;
    }

    const data = {
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'password',
      username: this.username,
      password: this.password,
    };

    this.tokenFetchPromise = axios
      .post(`${this.baseUrl}/aladdin/api/v1/issue-token`, data, {
        headers: { 'Content-Type': 'application/json' },
      })
      .then((res) => {
        this.accessToken = res.data.access_token;
        this.tokenExpiry = Date.now() + res.data.expires_in * 1000;
        return this.accessToken;
      })
      .catch((err) => {
        console.error('Token Error:', err.response?.data || err.message);
        throw err;
      })
      .finally(() => {
        this.tokenFetchPromise = null;
      });

    return this.tokenFetchPromise;
  }

  // create pathao order
  async createPathaoOrder(order: any) {
    const token = await this.getPathaoAccessToken();

    try {
      const res = await axios.post(
        `${this.baseUrl}/aladdin/api/v1/orders`,
        order,
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
      );

      return res.data;
    } catch (err) {
      console.error('Create Order Error:', err.response?.data || err.message);
      throw err;
    }
  }

  // create new buy
  // The order row and its items are written in one transaction, so a failure
  // part-way leaves nothing behind and the customer can safely retry.
  async createNewBuy(myDto) {
    const cartIds: number[] = Array.isArray(myDto?.carts) ? myDto.carts : [];
    if (cartIds.length === 0) {
      throw new HttpException('No items to order', HttpStatus.BAD_REQUEST);
    }

    // Don't trust the browser: the storefront only ever sends a Bangladeshi
    // mobile number and one of the published delivery fees (free for pickup).
    if (!/^01[3-9]\d{8}$/.test(String(myDto.phone_no || ''))) {
      throw new HttpException(
        'Please enter a valid mobile number like 01XXXXXXXXX.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const fee = Number(myDto.deliveryFee);
    const expectedFee = myDto.isPickup
      ? 0
      : expectedDeliveryFee(String(myDto.region || ''), String(myDto.city || ''));
    if (fee !== expectedFee) {
      throw new HttpException('Invalid delivery fee.', HttpStatus.BAD_REQUEST);
    }

    // The items total the shopper was shown (whole taka). When sent, the order
    // is refused unless the prices charged now come to exactly that: a
    // discount that started or ended while they were checking out must not
    // silently change what they pay. Optional while older pages are open.
    let expectedItemsTotal: number | undefined;
    if (myDto?.expectedItemsTotal !== undefined && myDto?.expectedItemsTotal !== null) {
      expectedItemsTotal = Number(myDto.expectedItemsTotal);
      if (!Number.isInteger(expectedItemsTotal) || expectedItemsTotal < 0) {
        throw new HttpException('Invalid order total.', HttpStatus.BAD_REQUEST);
      }
    }

    // Keep the customer's own note visible to the admin alongside the status.
    const customerNote =
      typeof myDto.notes === 'string' ? myDto.notes.trim() : '';

    // Only take the customer-facing fields from the request. Anything else
    // (PaymentDone, isChecked, dates...) is set by the server or the admin.
    const orderData = {
      fullName: myDto.fullName,
      region: myDto.region,
      city: myDto.city,
      address: myDto.address,
      phone_no: myDto.phone_no,
      BuyingDate: new Date(),
      deliveryFee: fee,
      facebookProfile: myDto.facebookProfile,
      isPickup: !!myDto.isPickup,
      pickupCenter: myDto.pickupCenter,
      deliveryStatus: await this.getDeliveryStatusById(1),
      // Checkout only ever records cash on delivery (1) or pay at pickup (8)
      // up front; online payment is recorded later through add-payment.
      paymentMethod: await this.getPayLaterMethod(
        Number(myDto?.paymentMethodId) === 8 ? 'pickup' : 'cod',
      ),
      trackingToken: uuidv4(),
      adminNote: customerNote
        ? `Order created. Customer note: ${customerNote}`.slice(0, 250)
        : 'Order created.',
    };

    this.variantStock.assertReady();
    const savedBuy = await this.buyingHistoryRepo.manager.transaction(
      async (manager) => {
        const newBuy = manager
          .getRepository(this.buyingHistoryRepo.target)
          .create(orderData);
        const saved: any = await manager.save(newBuy);
        await this.createNewCartObject(saved, cartIds, manager, { expectedItemsTotal });
        return saved;
      },
    );
    return savedBuy;
  }

  // send message to customer
  async sendMessageToCustomer(myDto) {
    myDto.deliveryStatus = await this.getDeliveryStatusById(
      myDto?.deliveryStatusId || 1,
    );
    myDto.paymentMethod = myDto?.paymentMethodId
      ? await this.getPaymentMethodById(myDto.paymentMethodId)
      : await this.getPayLaterMethod('cod');
    myDto.trackingToken = uuidv4();
    const newBuy = this.buyingHistoryRepo.create({ ...myDto });

    const savedBuy = await this.buyingHistoryRepo.save(newBuy);
    return savedBuy;
  }

  // send customization request
  async handleDesignRequest(designData: any) {
    const userInfo = await this.getUserByEmail(designData.email);

    // Map the designData to a CustomizationRequest entity
    const customizationRequest = this.customReqRepo.create({
      size: designData?.size,
      quantity: designData?.quantity,
      color: designData.color,
      side: designData.side || 'front',
      specialInstructions: designData.specialInstructions || 0,
      // elements: designData.elements,
      previewImage: designData.previewImage,
      phone: designData.phone,
      name: designData.name,
      address: designData.address,
      groupId: designData?.groupId,
      user: userInfo,
    });

    // Save the request to the database
    const res = await this.customReqRepo.save(customizationRequest);
    return res;
    // You can add additional business logic here, like sending an email or notification
  }

  // custom text store
  async handleCustomTextElement(element, id: number) {
    try {
      const obj = await this.customReqRepo.findOne({
        where: {
          id: id,
        },
      });

      if (!obj) {
        throw new NotFoundException('object not found');
      }

      const newTextObj = new CustomTextElement();
      newTextObj.customReq = obj;
      newTextObj.fontFamily = element.style.fontFamily;
      newTextObj.color = element.style.color;
      newTextObj.fontWeight = element.style.fontWeight;
      newTextObj.fontSize = element.style.fontSize;
      newTextObj.content = element.content;
      newTextObj.width = element.width;
      newTextObj.height = element.height;
      newTextObj.x = element.x;
      newTextObj.y = element.y;
      newTextObj.rotation = parseInt(element.style.rotation, 10); // Ensure y is an integer

      const newTextElement = this.customTextRepo.create(newTextObj);

      return await this.customTextRepo.save(newTextElement);
    } catch (error) {
      throw new InternalServerErrorException('Failed to create new text');
    }
  }

  // custom text store
  async handleCustomImageElement(element, id: number) {
    try {
      const obj = await this.customReqRepo.findOne({
        where: {
          id: id,
        },
      });

      if (!obj) {
        throw new NotFoundException('object not found');
      }

      // Parse numeric values
      element.height = parseInt(element.height, 10); // Ensure height is an integer
      element.width = parseInt(element.width); // Ensure width is a float (if necessary)
      element.originalHeight = parseInt(element.originalHeight, 10); // Ensure originalHeight is an integer
      element.originalWidth = parseInt(element.originalWidth, 10); // Ensure originalWidth is an integer
      element.x = parseInt(element.x, 10); // Ensure x is an integer
      element.y = parseInt(element.y, 10); // Ensure y is an integer
      element.rotation = parseInt(element.rotation, 10); // Ensure y is an integer

      element.customReq = obj;

      const newImgElement = this.customImgRepo.create(element);

      return await this.customImgRepo.save(newImgElement);
    } catch (error) {
      throw new InternalServerErrorException('Failed to create new image');
    }
  }

  // get all customization requests
  async getAllCustomizationRequests(
    email: string,
    id: string,
    isVerifiedAdmin = false,
  ) {
    if (!isVerifiedAdmin) {
      const userInfo = await this.getUserByEmail(email);
      if (!userInfo) {
        throw new UnauthorizedException(`User not found for email: ${email}`);
      }
    }
    // Derived only from the verified JWT on the request, never from the
    // (client-supplied) email above - see getAllBuyingHistories.
    const isAdmin = isVerifiedAdmin;
    const relations = ['user', 'customTexts', 'customImages'];

    if (isAdmin) {
      // admin: get all
      if (id == '0') return this.customReqRepo.find({ relations });
      return this.customReqRepo.find({
        where: {
          groupId: id,
        },
        relations,
      });
    } else {
      // normal user: only get their own
      if (id == '0')
        return this.customReqRepo.find({
          where: { user: { email } },
          relations,
        });

      return this.customReqRepo.find({
        where: { user: { email }, groupId: id },
        relations,
      });
    }
  }

  // The variant (colour + size) a cart line sells from: the one it was added
  // with, or for older lines the product's variant of that size (see
  // VariantStockService.variantForLine). Stock is shared by every product
  // type. When SELLING (forSale), the line's type must still list that
  // size, as before; putting stock back doesn't ask.
  private variantOfLine(
    manager: EntityManager,
    cart: CartsEntity,
    forSale = false,
  ) {
    return this.variantStock.variantForLine(
      manager,
      {
        variantId: (cart as any).variant?.id ?? null,
        productId: cart.product.id,
        size: cart.size,
      },
      forSale ? cart.category?.id ?? null : undefined,
    );
  }

  // Puts order lines' units back in stock (cancel, return, order deleted,
  // approved return request). Call inside a transaction.
  //
  //   - Exactly once: each line records what it took (stockTakenQuantity)
  //     and what was already put back (restockedQuantity); the line rows
  //     are locked first, so two admins clicking at once can't double it.
  //   - Lines ordered before stockTakenQuantity existed are skipped: the old
  //     checkout sometimes sold without taking stock.
  //   - Units go back to the line's variant (colour + size). A variant the
  //     admin has since retired (size or colour removed) is not sold any
  //     more, so nothing is put back for it; the same as the old rule "if
  //     that size no longer exists, nothing is put back".
  //   - Lock order matches checkout (lines, then variants lowest id first,
  //     then stock rows, then products lowest id first), so this can't
  //     deadlock with it.
  //   - "In stock" comes back on for a product that had sold out.
  //
  // Returns the units put back per cart id.
  private async putBackStock(
    manager: EntityManager,
    wanted: { cartId: number; units: number | 'all' }[],
  ): Promise<Map<number, number>> {
    const putBack = new Map<number, number>();
    const ids = uniqueSortedIds(wanted.map((w) => w.cartId));
    if (ids.length === 0) return putBack;

    await manager.query(
      `SELECT id FROM cart WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`,
      [ids],
    );
    const carts = await manager.getRepository(CartsEntity).find({
      where: { id: In(ids) },
      relations: ['product', 'variant'],
      order: { id: 'ASC' },
    });

    const plan: {
      cartId: number;
      productId: number;
      stockRowId: number;
      quantity: number;
      label: string;
    }[] = [];
    for (const cart of carts) {
      const w = wanted.find((x) => Number(x.cartId) === cart.id);
      const n = unitsToPutBack(
        cart.stockTakenQuantity,
        cart.restockedQuantity,
        w?.units ?? 0,
      );
      if (n <= 0 || !cart.product) continue;
      const v = await this.variantOfLine(manager, cart);
      if (!v || v.retired) {
        console.warn(
          `Stock not put back for cart ${cart.id}: product ${cart.product.id} no longer sells this size/colour.`,
        );
        continue;
      }
      plan.push({
        cartId: cart.id,
        productId: cart.product.id,
        stockRowId: v.id,
        quantity: n,
        label: '',
      });
    }
    if (plan.length === 0) return putBack;

    const productIds = uniqueSortedIds(plan.map((p) => p.productId));
    const before = new Map<number, number>();
    for (const id of productIds)
      before.set(id, await this.variantStock.stockTotal(manager, id));

    // totalPerStockRow: one statement per variant, lowest id first.
    for (const row of totalPerStockRow(plan)) {
      await manager.query(
        `UPDATE product_variant SET stock = stock + $1, "updatedAt" = now() WHERE id = $2`,
        [row.quantity, row.stockRowId],
      );
    }
    await this.variantStock.deriveStockRows(manager, productIds);
    for (const p of plan) {
      await manager.query(
        `UPDATE cart SET "restockedQuantity" = "restockedQuantity" + $1 WHERE id = $2`,
        [p.quantity, p.cartId],
      );
      putBack.set(p.cartId, p.quantity);
    }
    for (const id of productIds) {
      if (
        cameBackInStock(
          before.get(id),
          await this.variantStock.stockTotal(manager, id),
        )
      ) {
        await manager.query(
          `UPDATE product SET "ifStock" = true WHERE id = $1`,
          [id],
        );
      }
    }
    return putBack;
  }

  // Every line of an order, all units still out.
  private async putBackWholeOrder(manager: EntityManager, historyId: number) {
    const lines = await manager.query(
      `SELECT id FROM cart WHERE "historyId" = $1`,
      [historyId],
    );
    return this.putBackStock(
      manager,
      lines.map((l) => ({ cartId: Number(l.id), units: 'all' as const })),
    );
  }

  // ---- order totals after cancel/return (rules in order-totals.ts) -------
  // All of these run inside a transaction with the line(s) already locked.

  // Requests on a line approved by the old code, which took units off
  // without recording how many.
  private async oldApprovalsOn(manager: EntityManager, cartId: number) {
    const [r] = await manager.query(
      `SELECT count(*)::int AS n FROM "returnORcancel"
        WHERE "cartId" = $1 AND "isApproved" AND "unitsRemoved" IS NULL`,
      [cartId],
    );
    return Number(r?.n) || 0;
  }

  // The line as ordered. For a line ordered before that was saved at
  // checkout it is worked out from the line now and saved; null when it
  // can't be known (see snapshotForOldLine).
  private async pricingOf(
    manager: EntityManager,
    cart: CartsEntity,
  ): Promise<LinePricing | null> {
    if (
      cart.orderedQuantity !== null &&
      cart.orderedQuantity !== undefined &&
      cart.orderedTotalPrice !== null &&
      cart.orderedTotalPrice !== undefined
    ) {
      return {
        orderedQuantity: cart.orderedQuantity,
        orderedTotalPrice: cart.orderedTotalPrice,
        unitPrice: cart.unitPrice ?? null,
      };
    }
    const snap = snapshotForOldLine(
      cart,
      await this.oldApprovalsOn(manager, cart.id),
    );
    if (!snap) return null;
    await manager.query(
      `UPDATE cart SET "orderedQuantity" = $1, "orderedTotalPrice" = $2
        WHERE id = $3 AND "orderedQuantity" IS NULL`,
      [snap.orderedQuantity, snap.orderedTotalPrice, cart.id],
    );
    return snap;
  }

  // Takes `units` off an order line and lowers its total to match.
  // amountRemoved is null when the total couldn't be worked out (an older
  // line the old approval code had already changed); then only the
  // quantity changes - unless nothing is left, which is always ৳0.
  private async takeOffLine(
    manager: EntityManager,
    cart: CartsEntity,
    units: number,
  ): Promise<{ amountRemoved: number | null }> {
    const remaining = Math.max(0, Number(cart.Quantity) - units);
    const pricing = await this.pricingOf(manager, cart);
    const newTotal =
      remaining === 0 ? 0 : pricing ? lineTotalFor(pricing, remaining) : null;
    if (newTotal === null) {
      await manager.query(`UPDATE cart SET "Quantity" = $1 WHERE id = $2`, [
        remaining,
        cart.id,
      ]);
      return { amountRemoved: null };
    }
    const oldTotal = Number(cart.totalPrice) || 0;
    const total = Math.min(newTotal, oldTotal);
    await manager.query(
      `UPDATE cart SET "Quantity" = $1, "totalPrice" = $2 WHERE id = $3`,
      [remaining, total, cart.id],
    );
    return { amountRemoved: oldTotal - total };
  }

  // Whole order cancelled/returned: every line to 0 units and ৳0. What was
  // ordered stays in orderedQuantity/orderedTotalPrice (saved first for
  // older lines where it can be known).
  private async clearWholeOrder(manager: EntityManager, historyId: number) {
    const lines = await manager.getRepository(CartsEntity).find({
      where: { history: { id: historyId } },
      order: { id: 'ASC' },
    });
    for (const cart of lines) {
      if (Number(cart.Quantity) > 0) await this.pricingOf(manager, cart);
      await manager.query(
        `UPDATE cart SET "Quantity" = 0, "totalPrice" = 0 WHERE id = $1`,
        [cart.id],
      );
    }
    await this.dropFeeIfNothingLeft(manager, historyId);
  }

  // Nothing left on the order and it never shipped: drop the delivery fee
  // too, keeping the original in orderedDeliveryFee. An order that shipped
  // keeps its fee (the courier was booked or paid). Order row must be
  // locked. Returns whether the fee was dropped.
  private async dropFeeIfNothingLeft(
    manager: EntityManager,
    historyId: number,
  ): Promise<boolean> {
    const [h] = await manager.query(
      `SELECT "deliveryFee", "droppedOffDate", "outDate", "deliveredDate",
              "returnDate", "courierInfoId"
         FROM "buying-history" WHERE id = $1`,
      [historyId],
    );
    if (!h || !(Number(h.deliveryFee) > 0) || hasShipped(h)) return false;
    const [c] = await manager.query(
      `SELECT count(*)::int AS lines,
              count(*) FILTER (WHERE "Quantity" > 0)::int AS "withItems"
         FROM cart WHERE "historyId" = $1`,
      [historyId],
    );
    if (!(Number(c?.lines) > 0) || Number(c?.withItems) > 0) return false;
    await manager.query(
      `UPDATE "buying-history"
          SET "orderedDeliveryFee" = COALESCE("orderedDeliveryFee", "deliveryFee"),
              "deliveryFee" = 0
        WHERE id = $1`,
      [historyId],
    );
    return true;
  }

  // create new cart object
  // Runs inside createNewBuy's transaction: if ANY line fails, the whole
  // order rolls back - no order row, no claimed carts, no stock change.
  //
  // 1. Each cart is claimed with a conditional update (isBought false ->
  //    true), so a cart already in an order - or claimed by a concurrent
  //    request - is rejected.
  // 2. Every line must have a sellable variant (colour + size); stock 0 =
  //    sold out. Stock is shared by every product type.
  // 3. Stock is checked and deducted in ONE statement per variant
  //    (UPDATE ... WHERE stock >= wanted), using the TOTAL of all lines for
  //    that variant. The row lock is held until commit, so two orders for
  //    the last unit can't both succeed. Variants are locked lowest id first
  //    so two orders sharing them can't deadlock.
  // 4. The line is priced from its variant: the size's price if it has one,
  //    else the product's selling price; discount and VAT from the product.
  async createNewCartObject(
    buy,
    cartsData,
    manager,
    { expectedItemsTotal, now = Date.now() }: { expectedItemsTotal?: number; now?: number } = {},
  ) {
    const cartRepo = manager.getRepository(this.cartRepo.target);
    const productRepo = manager.getRepository(this.productRepo.target);

    // ---- 1 + 2: claim every line and find its variant -------------------
    const lines: {
      cart: CartsEntity;
      stockRowId: number;
      label: string;
      priceOverride: number | null;
    }[] = [];
    // Unique and lowest id first: a repeated id is one line, not a 409, and
    // every order claims its carts in the same order.
    for (const cartDataId of uniqueSortedIds(cartsData)) {
      const claimed = await cartRepo.update(
        { id: cartDataId, isBought: false },
        { isBought: true },
      );
      if (!claimed.affected) {
        throw new HttpException(
          'Some items in your cart were already ordered or no longer exist. Please refresh your cart.',
          HttpStatus.CONFLICT,
        );
      }

      const cart = await cartRepo.findOne({
        where: { id: cartDataId },
        relations: ['product', 'category', 'variant'],
      });
      const label = lineLabel(
        cart?.ProductName || cart?.product?.name || 'This item',
        normalizeSizeName(cart?.size),
      );
      if (!cart?.product) {
        throw new HttpException(
          noLongerAvailableMessage(label),
          HttpStatus.CONFLICT,
        );
      }
      if (!isValidLineQuantity(cart.Quantity)) {
        throw new HttpException(
          `The quantity of ${label} is not valid. Please update your cart.`,
          HttpStatus.BAD_REQUEST,
        );
      }
      if (Number(cart.Quantity) > MAX_LINE_QUANTITY) {
        throw new HttpException(tooManyMessage(label), HttpStatus.BAD_REQUEST);
      }

      const variant = await this.variantOfLine(manager, cart, true);
      if (!variant || variant.retired) {
        throw new HttpException(
          noLongerAvailableMessage(label),
          HttpStatus.CONFLICT,
        );
      }
      lines.push({
        cart,
        stockRowId: variant.id,
        label,
        priceOverride: variant.priceOverride,
      });
    }

    // ---- 3: check + deduct atomically, per variant ----------------------
    for (const row of totalPerStockRow(
      lines.map((l) => ({
        stockRowId: l.stockRowId,
        quantity: Number(l.cart.Quantity),
        label: l.label,
      })),
    )) {
      const res = await updateReturning(manager,
        `UPDATE product_variant SET stock = stock - $1, "updatedAt" = now()
          WHERE id = $2 AND stock >= $1 AND NOT retired
          RETURNING id`,
        [row.quantity, row.stockRowId],
      );
      if (!res.length) {
        const [left] = await manager.query(
          `SELECT stock, retired FROM product_variant WHERE id = $1`,
          [row.stockRowId],
        );
        if (!left || left.retired) {
          throw new HttpException(
            noLongerAvailableMessage(row.label),
            HttpStatus.CONFLICT,
          );
        }
        throw new HttpException(
          notEnoughStockMessage(
            row.label,
            Number(left?.stock) || 0,
            row.quantity,
          ),
          HttpStatus.CONFLICT,
        );
      }
    }

    // ---- the old rows show the new shared numbers -----------------------
    const productIds = uniqueSortedIds(lines.map((l) => l.cart.product.id));
    await this.variantStock.deriveStockRows(manager, productIds);

    // ---- sales count: +1 per line, products locked lowest id first ------
    // increment() is a single UPDATE, so two orders at once can't lose a count.
    for (const [productId, count] of linesPerProduct(
      lines.map((l) => l.cart.product.id),
    )) {
      await productRepo.increment({ id: productId }, 'salesCount', count);
    }

    // ---- "In stock" label: off for every product that just sold out -----
    // Only product rows, after the variants and stock rows: same lock order.
    await manager.query(
      `UPDATE product p SET "ifStock" = false
        WHERE p.id = ANY($1::int[]) AND p."ifStock" = true
          AND NOT EXISTS (SELECT 1 FROM product_variant v
                           WHERE v."productId" = p.id AND v."categoryId" IS NULL
                             AND NOT v.retired AND v.stock > 0)`,
      [productIds],
    );

    // ---- attach every line to the order ---------------------------------
    let attached = 0;
    let itemsTotal = 0;
    for (const { cart, stockRowId, priceOverride } of lines) {
      cart.isBought = true;
      // What this line took, so a cancel/return can put exactly that back.
      cart.stockTakenQuantity = Number(cart.Quantity);
      cart.restockedQuantity = 0;
      // Linked to the variant it took stock from (older lines had none).
      cart.variant = { id: stockRowId } as any;
      // The ONE discount that applies: the highest live one of the product's
      // own and its types' (src/Pricing/discounts.ts), at one moment for
      // the whole order. Whole taka per unit (chargedUnitPriceOf), so the
      // line is exactly unit x quantity, as the storefront shows it.
      const best = bestDiscount(cart.product, now);
      const base = basePriceOf(cart.product.sellingPrice, priceOverride);
      const unit = chargedUnitPriceOf({
        ...cart.product,
        sellingPrice: base,
        discountPercentage: best.percent,
      });
      cart.totalPrice = unit * Number(cart.Quantity);
      // The line as ordered, kept when items are later cancelled/returned.
      cart.unitPrice = unit;
      // ...and its price without the discount, for the order pages.
      cart.regularUnitPrice = chargedUnitPriceOf({
        ...cart.product,
        sellingPrice: base,
        discountPercentage: 0,
      });
      cart.orderedQuantity = Number(cart.Quantity);
      cart.orderedTotalPrice = cart.totalPrice;
      // which discount it got (for the order page and reports)
      cart.discountPercent = best.percent;
      cart.discountSource = best.source;
      cart.history = buy;
      await cartRepo.save(cart);
      itemsTotal += cart.totalPrice;
      attached += 1;
    }

    // Refused (and everything above rolled back) when the shopper saw a
    // different total: a discount started or ended meanwhile.
    if (expectedItemsTotal !== undefined && itemsTotal !== expectedItemsTotal) {
      throw new HttpException(
        `Prices changed while you were checking out: the items now come to ৳${itemsTotal}, not ৳${expectedItemsTotal}. Please review your order and place it again.`,
        HttpStatus.CONFLICT,
      );
    }

    // An order with no items attached is useless - roll it back.
    if (attached === 0) {
      throw new HttpException(
        'None of the items could be ordered.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return true;
  }

  // Units of one variant in a shopper's cart, not yet ordered.
  private async unboughtInCart(
    manager: EntityManager,
    email: string,
    variantId: number,
  ): Promise<number> {
    const [row] = await manager.query(
      `SELECT COALESCE(SUM(c."Quantity"), 0)::int AS n
         FROM cart c JOIN users u ON u.id = c."customerId"
        WHERE u.email = $1 AND c."variantId" = $2 AND c."isBought" = false`,
      [email, variantId],
    );
    return Number(row?.n) || 0;
  }

  // change the quantity of a cart item that hasn't been ordered yet.
  // Same proof of ownership as the cart listing: the item must belong to the
  // caller's email.
  async updateCartQuantity(uniqueId: string, email?: string, quantity?: number) {
    const qty = Number(quantity);
    if (!email || !uniqueId) {
      throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_LINE_QUANTITY) {
      throw new HttpException(
        `Quantity must be between 1 and ${MAX_LINE_QUANTITY}.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    const cart = await this.cartRepo.findOne({
      where: { uniqueId, isBought: false, customer: { email } },
      relations: ['product', 'category', 'variant'],
    });
    if (!cart) {
      throw new NotFoundException('Cart item not found.');
    }

    // Don't let the cart hold more than is in stock (0 = sold out). Same
    // variant as the order will use. Advisory only: the order re-checks
    // atomically, since stock can change between now and checkout.
    const label = lineLabel(
      cart.ProductName || cart.product?.name || 'This item',
      normalizeSizeName(cart.size),
    );
    const variant = cart.product
      ? await this.variantOfLine(this.cartRepo.manager, cart, true)
      : null;
    if (!variant || variant.retired) {
      throw new HttpException(
        noLongerAvailableMessage(label),
        HttpStatus.CONFLICT,
      );
    }
    if (!(variant.stock > 0)) {
      throw new HttpException(
        `Sorry, ${label} is sold out.`,
        HttpStatus.CONFLICT,
      );
    }
    // Other lines of the same colour and size in this cart count too
    // (checkout adds them up).
    const others =
      (await this.unboughtInCart(this.cartRepo.manager, email, variant.id)) -
      (Number(cart.Quantity) || 0);
    if (qty + Math.max(0, others) > variant.stock) {
      throw new HttpException(
        cartLimitMessage(variant.stock, Math.max(0, others)),
        HttpStatus.CONFLICT,
      );
    }

    await this.cartRepo.update(cart.id, { Quantity: qty });
    return { id: cart.id, uniqueId, Quantity: qty };
  }

  // create new cart
  async createNewCart(myDto) {
    // Same rule the order applies: a whole number, at least 1. The order
    // re-checks (older carts may hold anything), this just stops new bad
    // lines - e.g. a sold-out size added with quantity 0 - at the door.
    if (!isValidLineQuantity(myDto?.Quantity)) {
      throw new HttpException(
        'Quantity must be a whole number of at least 1.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (Number(myDto.Quantity) > MAX_LINE_QUANTITY) {
      throw new HttpException(tooManyMessage(), HttpStatus.BAD_REQUEST);
    }
    this.variantStock.assertReady();
    const selectedProduct = await this.getProductById(myDto.productId);
    if (!selectedProduct) {
      throw new NotFoundException(
        'Sorry, this product is no longer available. Please refresh the page.',
      );
    }
    // The colour + size being bought. The new storefront sends variantId;
    // pages cached before it (and the old one) send the size name and the
    // product's colour, which still works for products with one colour.
    const variant = await this.variantStock.variantForNewLine(
      this.cartRepo.manager,
      selectedProduct.id,
      {
        variantId: myDto?.variantId,
        colorId: myDto?.colorId,
        size: myDto?.size,
        categoryId: myDto?.category,
      },
    );
    // A sold-out colour and size can't be added (checkout would refuse it
    // anyway; this says so at once).
    if (!(Number(variant.stock) > 0)) {
      throw new HttpException(
        'Sorry, this size is sold out in that colour.',
        HttpStatus.CONFLICT,
      );
    }
    // Nor more than is in stock, counting what this shopper's cart already
    // holds of the same colour and size: adding 10 twice with 10 left used
    // to fill the cart with 20 that checkout then refused. Advisory (a cart
    // doesn't hold stock; checkout re-checks atomically). Buy now checks
    // out only the new line, so only that line counts.
    const left = Number(variant.stock);
    const inCart =
      myDto?.customerEmail && myDto?.buyNow !== true
        ? await this.unboughtInCart(
            this.cartRepo.manager,
            myDto.customerEmail,
            variant.id,
          )
        : 0;
    if (Number(myDto.Quantity) + inCart > left) {
      throw new HttpException(
        cartLimitMessage(left, inCart),
        HttpStatus.CONFLICT,
      );
    }
    const category =
      myDto?.category && (await this.getSubSubCategoryById(myDto.category));

    // Check if customer exists, create one if not
    let customer = null; // null if no email is provided
    if (myDto?.customerEmail) {
      customer = await this.getUserByEmail(myDto.customerEmail);
      if (!customer) {
        // Create a new customer if not found
        customer = await this.userRepo.save({ email: myDto.customerEmail });
      }
    }

    const coupon =
      myDto?.couponId && (await this.getCouponById(myDto?.couponId));

    // Only the fields a shopper chooses. This used to copy the whole request
    // body onto the row, so a request could set id (overwrite someone else's
    // cart), isBought/history (attach a line to an existing order),
    // totalPrice, or the stock bookkeeping that cancel/return trusts.
    // Colour and size come from the variant, not from the request.
    const newCart = this.cartRepo.create({
      product: selectedProduct,
      category: category || undefined,
      customer,
      coupon: coupon || undefined,
      uniqueId: uuidv4(),
      ProductName: [variant.colorName, selectedProduct.name]
        .filter(Boolean)
        .join(' '),
      colorName: variant.colorName,
      variant: { id: variant.id } as any,
      Quantity: Number(myDto.Quantity),
      size: variant.sizeName ?? undefined,
      maleSize: myDto.maleSize,
      femaleSize: myDto.femaleSize,
    });

    let savedProduct;
    try {
      savedProduct = await this.cartRepo.save(newCart);
    } catch (e) {
      // The size disappeared meanwhile (its product was just combined into
      // another one, docs/COMBINE_PRODUCTS.md): a stale page.
      if ((e as any)?.code === '23503') {
        throw new HttpException(
          'Sorry, this item is no longer available in that size or colour. Please refresh the page.',
          HttpStatus.CONFLICT,
        );
      }
      throw e;
    }
    // If the product was combined into another while this line was being
    // added, its size now belongs to that product: the line follows it, so
    // it can be checked out (checkout matches a line's product and size).
    await this.cartRepo.manager.query(
      `UPDATE cart c SET "productId" = v."productId"
         FROM product_variant v
        WHERE c.id = $1 AND v.id = c."variantId" AND c."productId" IS DISTINCT FROM v."productId"`,
      [savedProduct.id],
    );
    // The size's own price, so a page using this line (buy-now) shows what
    // checkout charges (same shape as the cart listing's `variant`).
    (savedProduct as any).variant = {
      id: variant.id,
      priceOverride: variant.priceOverride,
    };
    return savedProduct;
  }

  // create new wish
  async createNewWish(myDto) {
    if (!myDto.productId || !myDto.customerEmail) {
      throw new BadRequestException(
        'Product ID and customer email are required',
      );
    }

    try {
      let product = await this.getProductById(myDto.productId);
      if (!product) {
        throw new NotFoundException('Product not found');
      }
      // an old page of a combined product: wish for the product it became
      if (product.mergedIntoId != null) {
        const details: any = await this.getProductDetails(myDto.productId);
        const target = details?.mergedInto?.slug
          ? await this.getProductById(details.mergedInto.slug)
          : null;
        if (!target) throw new NotFoundException('Product not found');
        product = target;
      }

      let customer = await this.getUserByEmail(myDto.customerEmail);
      if (!customer) {
        customer = await this.userRepo.save({ email: myDto.customerEmail });
      }

      const newWish = this.wishRepo.create({ product, customer });

      return await this.wishRepo.save(newWish);
    } catch (error) {
      throw new InternalServerErrorException('Failed to create new wish');
    }
  }

  // get all wishlist of a customer
  getWishByUser(email: string) {
    return this.wishRepo.find({
      where: { customer: { email: email } },
      relations: ['product', 'customer'],
    });
  }

  // get all product product ids
  async generateProductIds() {
    const allProducts = await this.viewAllProducts({
      publishable: true,
    });

    for (const pd of allProducts) {
      if (pd.productId != null || pd.productId != '') return;


      const slug = pd.name
        .toLowerCase()
        .replace(/\s+/g, '-') // replace spaces with dashes
        .replace(/[^a-z0-9\-]/g, ''); // remove special chars

      pd.productId = `${slug}-${pd.id}`;

      // update each product
      await this.productRepo.update(pd.id, { productId: pd.productId });
    }

    return {
      message: `Updated ${allProducts.length} products with productIds.`,
    };
  }

  // create new product (the old add form: one colour, stock per type x size)
  // Product, listings and stock are saved in ONE transaction, so a refused
  // stock entry never leaves a half-made product behind.
  async createNewProduct(myDto) {
    this.variantStock.assertReady();
    let entries;
    try {
      entries = parseCatsInfo(myDto.catsInfo);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const selectedColor = myDto.color
      ? await this.getColorByName(myDto.color)
      : null;
    myDto.color = selectedColor;
    // The discount only through its check; never the copies the server
    // keeps itself (this old form saves the whole body).
    const discount = this.discountFields(myDto, null);
    for (const k of [
      'discountPercentage', 'discountStartsAt', 'discountEndsAt', 'typeDiscounts',
      'mergedIntoId', 'mergedAt', 'priceFrom', 'priceTo', 'colourCount', 'colourIds',
    ]) {
      delete myDto[k];
    }
    Object.assign(myDto, discount);

    // add thumb image
    myDto.thumbImage = await this.compressImage(myDto.filename, 'thumb');

    return this.productRepo.manager.transaction(async (m) => {
      const repo = m.getRepository(ProductEntity);
      const lastProduct = await repo.find({ order: { id: 'DESC' }, take: 1 });
      const slug = String(myDto.name || '')
        .toLowerCase()
        .replace(/\s+/g, '-') // replace spaces with dashes
        .replace(/[^a-z0-9\-]/g, ''); // remove special chars
      // if no products exist yet, start from 1
      const nextId = lastProduct.length === 1 ? lastProduct[0].id + 1 : 1;
      myDto.productId = `${slug}-${nextId}`;
      delete myDto.catsInfo;
      delete myDto.id;
      myDto.ifStock = false;
      if (myDto.ageBadge !== undefined) myDto.ageBadge = parseAgeBadge(myDto.ageBadge);
      if (myDto.displayPriority !== undefined) {
        myDto.displayPriority = parseDisplayPriority(myDto.displayPriority);
      }

      const saved = await repo.save(repo.create({ ...myDto } as Partial<ProductEntity>));
      await this.saveLegacyStock(
        m,
        (saved as any).id,
        selectedColor?.id ?? null,
        entries,
        true,
      );
      const total = await this.variantStock.stockTotal(m, (saved as any).id);
      if (total > 0) {
        await m.query(`UPDATE product SET "ifStock" = true WHERE id = $1`, [
          (saved as any).id,
        ]);
        (saved as any).ifStock = true;
      }
      await this.refreshProductSummary(m, [(saved as any).id]);
      return saved;
    });
  }

  // compress image
  async compressImage2(inputPath: string, outputPath: string) {
    try {
      const thumbDir = path.dirname(outputPath);
      if (!fs.existsSync(thumbDir)) {
        fs.mkdirSync(thumbDir, { recursive: true });
      }

      // Convert to absolute paths
      const absInputPath = path.resolve(inputPath);
      const absOutputPath = path.resolve(outputPath);

      await sharp(absInputPath)
        .resize({
          width: 800,
          withoutEnlargement: true,
        })
        .webp({ quality: 80 })
        .toFile(absOutputPath);

    } catch (err) {
      console.error(
        `❌ Failed to compress image for ${inputPath}:`,
        err.message,
      );
      throw err;
    }
  }

  // create new arrivals
  async addNewArrivals(myDto) {
    try {
      const serial = parseInt(myDto.serial, 10);
      this.validateArrivalSerial(serial);
      const { name, description } = this.cleanArrivalText(myDto);

      const category = await this.subSubCategoryRepo.findOne({
        where: { id: parseInt(myDto.category) },
      });

      if (!category) {
        throw new NotFoundException(
          `Category with ID ${myDto.category} not found`,
        );
      }

      const filename = await this.compressImage(myDto.filename, 'thumb');

      // Retire the current arrival and create its replacement together, so a
      // failed save can't leave the slot empty.
      return await this.newArrivalRepo.manager.transaction(async (manager) => {
        const repo = manager.getRepository(NewArrivalEntity);
        const current = await repo.find({
          where: { serial: serial.toString(), isActive: true },
        });
        for (const arrival of current) {
          arrival.serial = 'discontinued';
          arrival.isActive = false;
        }
        if (current.length > 0) await repo.save(current);

        const newArrival = repo.create({
          name,
          description,
          category: myDto.category,
          serial: serial.toString(),
          filename,
          subsub: category,
        });
        return repo.save(newArrival);
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ConflictException('Failed to create new arrival');
    }
  }

  // edit an active arrival in place; the image is only replaced when a new
  // one is uploaded
  async updateNewArrival(id: number, myDto, uploadedFilename?: string) {
    const arrival = await this.newArrivalRepo.findOne({
      where: { id },
      relations: ['subsub'],
    });
    if (!arrival || !arrival.isActive || arrival.serial === 'discontinued') {
      throw new NotFoundException('New arrival not found');
    }

    const { name, description } = this.cleanArrivalText(myDto);

    const category = await this.subSubCategoryRepo.findOne({
      where: { id: parseInt(myDto.category) },
    });
    if (!category) {
      throw new NotFoundException(
        `Category with ID ${myDto.category} not found`,
      );
    }

    arrival.name = name;
    arrival.description = description;
    arrival.category = String(category.id);
    arrival.subsub = category;
    if (uploadedFilename) {
      arrival.filename = await this.compressImage(uploadedFilename, 'thumb');
    }

    return this.newArrivalRepo.save(arrival);
  }

  async discontinueNewArrival(id: number) {
    const arrival = await this.newArrivalRepo.findOne({ where: { id } });

    // 1. Guard Clause: Check existence
    if (!arrival) {
      throw new HttpException('New Arrival not found', HttpStatus.NOT_FOUND);
    }

    // 2. Guard Clause: Check state
    if (!arrival.isActive) {
      throw new HttpException(
        'Arrival is already discontinued',
        HttpStatus.BAD_REQUEST,
      );
    }

    // 3. Update and Save
    // Using .save() is generally preferred over .update() when you already have the entity
    arrival.isActive = false;
    await this.newArrivalRepo.save(arrival);

    return {
      message: 'New Arrival discontinued successfully',
    };
  }

  // Same limits as the admin form (name 100, description 500).
  private cleanArrivalText(myDto): { name: string; description: string } {
    const name = typeof myDto.name === 'string' ? myDto.name.trim() : '';
    const description =
      typeof myDto.description === 'string' ? myDto.description.trim() : '';
    if (!name || !description) {
      throw new BadRequestException('Name and description are required');
    }
    if (name.length > 100 || description.length > 500) {
      throw new BadRequestException(
        'Name must be at most 100 characters and description at most 500',
      );
    }
    return { name, description };
  }

  private validateArrivalSerial(serial: number): void {
    if (!Number.isInteger(serial) || serial < 1 || serial > 8) {
      throw new BadRequestException(`Serial must be between 1 and ${8}`);
    }
  }

  // add product photos
  async addProductPictures(myDto: any) {
    const latestProduct = await this.productRepo.findOne({
      where: { id: MoreThan(1) },
      order: { id: 'DESC' },
    });

    if (!latestProduct) {
      throw new Error('No product found');
    }

    const filenames: string[] = myDto.filenames;
    const failed: any[] = []; // define failed array properly

    for (const filename of filenames) {
      const productPicture = new ProductPictureEntity();
      productPicture.filename = filename;
      productPicture.product = latestProduct;

      try {
        productPicture.thumb = await this.compressImage(filename, 'side-thumb');

        await this.productPicRepo.save(productPicture);
      } catch (err) {
        failed.push({
          productId: latestProduct.id,
          filename,
          reason: err.message || 'Unknown error',
        });
      }
    }

    return {
      success: filenames.length - failed.length,
      failed,
    };
  }

  // update product photos
  async updateProductPictures(myDto: any) {
    // Retrieve product by ID
    const product = await this.productRepo.findOne({ where: { id: myDto.id } });

    if (!product) {
      throw new Error('No product found');
    }

    // If new filenames are provided, delete existing pictures
    if (myDto.filenames.length > 0) {
      const oldPictures = await this.productPicRepo.find({
        where: { product },
      });


      for (const pic of oldPictures) {
        const oldImagePath = pic.filename
          ? path.join('uploads', pic.filename)
          : null;
        const oldThumbPath = pic.thumb ? path.join('uploads', pic.thumb) : null;
        if (oldImagePath && fs.existsSync(oldImagePath)) {
          await unlinkAsync(oldImagePath);
        }

        if (oldThumbPath && fs.existsSync(oldThumbPath)) {
          await unlinkAsync(oldThumbPath);
        }
      }

      await this.productPicRepo.delete({ product });
    }

    const filenames: string[] = myDto.filenames;
    const failed: any[] = [];

    for (const filename of filenames) {
      const productPicture = new ProductPictureEntity();
      productPicture.filename = filename;
      productPicture.product = product;

      try {
        const tempThumb = await this.compressImage(filename, 'side-thumb');
        productPicture.thumb = tempThumb;

        await this.productPicRepo.save(productPicture);
      } catch (err) {
        failed.push({
          productId: product.id,
          filename,
          reason: err.message || 'Unknown error',
        });
      }
    }

    return {
      success: filenames.length - failed.length,
      failed,
    };
  }

  async compressImage(filename, location) {
    try {
      const ext = path.extname(filename);
      const baseName = filename.replace(ext, '');
      const thumbFileName = `${baseName}.webp`;

      const inputPath = path.join('uploads', filename);
      const outputPath = path.join('uploads', location, thumbFileName);

      const thumbDir = path.dirname(outputPath);
      if (!fs.existsSync(thumbDir)) {
        fs.mkdirSync(thumbDir, { recursive: true });
      }

      // Convert to absolute paths
      const absInputPath = path.resolve(inputPath);
      const absOutputPath = path.resolve(outputPath);

      await sharp(absInputPath)
        .resize({
          width: 800,
          withoutEnlargement: true,
        })
        .webp({ quality: 80 })
        .toFile(absOutputPath);

      return path.join(location, thumbFileName);
    } catch (err) {
      console.error(`❌ Failed to compress image`, err.message);
      throw err;
    }
  }

  // create new color object
  async createNewFileObject(product, filesData) {
    for (const fileData of filesData) {
      const file = this.productPicRepo.create({
        filename: fileData,
        isThumbnail: fileData?.isThumbnail || false,
        isFeatured: fileData?.isFeatured || false,
        product: product,
      });

      await this.productPicRepo.save(file);
    }
    return true;
  }

  // change category image
  async changeCategoryImage(id, myFile) {
    const user = await this.categoryRepo.findOneBy({ id });

    if (user) {
      user.filename = myFile; // Update the filename property with the new file value
      return await this.categoryRepo.save(user); // Save the updated user entity
    }

    return null; // Return null if no user found with the provided email
  }

  // get all images compressed
  async getImagesCompressed() {
    const allProducts = await this.productRepo.find({
      relations: ['productPictures'],
    });

    let compressed = 0;
    let skipped = 0;
    const failed: { productId: number; reason: string }[] = [];

    for (const product of allProducts) {
      const sidePic = product.productPictures?.[0];

      if (!sidePic || !sidePic.filename || sidePic.thumb) {
        skipped++;
        continue;
      }

      try {
        // Save thumb path
        sidePic.thumb = await this.compressImage(
          sidePic.filename,
          'side-thumb',
        );
        await this.productPicRepo.save(sidePic);
        compressed++;
      } catch (err) {
        failed.push({
          productId: product.id,
          reason: err.message || 'Unknown error',
        });
      }
    }

    return {
      totalProducts: allProducts.length,
      compressedImages: compressed,
      skippedProducts: skipped,
      failedOperations: failed.length,
      failedDetails: failed,
      message: `Compression finished: ${compressed} compressed, ${skipped} skipped, ${failed.length} failed.`,
    };
  }

  // change banner image
  async changeBannerImage(id: number, myFile: string) {
    const banner = await this.bannerRepo.findOneBy({ id });

    if (banner) {
      banner.filename = myFile; // Update the filename property with the new file value
      return await this.bannerRepo.save(banner); // Save the updated user entity
    }

    return null; // Return null if no user found with the provided email
  }

  async fraudCheck(phone: string) {
    const url = process.env.FRAUDURL;
    const apiKey = process.env.FRAUDSPY_API_KEY;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ phone }),
    });
    return res.json();
  }
}
