/* eslint-disable prettier/prettier */
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseInterceptors,
  UploadedFile,
  Res,
  UnauthorizedException,
  Session,
  Put,
  ParseFilePipe,
  MaxFileSizeValidator,
  FileTypeValidator,
  Delete,
  UsePipes,
  ValidationPipe,
  ParseIntPipe,
  Patch,
  Query,
  Headers,
  UploadedFiles,
  ParseFilePipeBuilder,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
  UseGuards,
  Req,
  HttpException,
} from '@nestjs/common';
import { AdminService } from '../Services/admin.service';
import { AdminForm } from '../DTOs/adminform.dto';
import { MulterError, diskStorage } from 'multer';
import {
  AnyFilesInterceptor,
  FileFieldsInterceptor,
  FileInterceptor,
  FilesInterceptor,
} from '@nestjs/platform-express';
import CouponForm from 'src/Global/DTOs/couponform.dto';
import ProductForm from 'src/Global/DTOs/productForm.dto';
import * as path from 'path';
import { extname } from 'path';
import * as fs from 'fs';
import { OrderAccessGuard } from '../Guards/order-access.guard';
import {
  CartOwnerGuard,
  assertCartOwner,
  isGuestCartEmail,
  normalizeEmail,
  requireProvenEmail,
} from '../Guards/cart-owner.guard';
import { FirebaseAuthGuard } from '../Guards/firebase-auth.guard';
import { randomBytes } from 'crypto';
import cloudinary from '../Services/cloudinary.config';
import {
  Authenticated,
  Public,
  RequireAnyPermission,
  RequirePermissions,
  SelfGuarded,
  StaffOnly,
} from 'src/Rbac/access.decorators';
import { RbacService } from 'src/Rbac/rbac.service';
import {
  OWNER_ONLY_PERMISSIONS,
  P,
  PERMISSION_GROUPS,
} from 'src/Rbac/permissions';

// Upload settings for the new-arrival endpoints. Stored names are unique and
// URL-safe: the thumbnail is named after the stored file, so a reused original
// name (e.g. "image.webp") must not overwrite an earlier thumbnail or be served
// from a stale browser cache.
const arrivalImageUpload = {
  fileFilter: (req: any, file: Express.Multer.File, cb: any) => {
    if (/\.(jpg|jpeg|png|webp|gif)$/i.test(file.originalname)) cb(null, true);
    else cb(new MulterError('LIMIT_UNEXPECTED_FILE', 'filename'), false);
  },
  limits: { fileSize: 30000000 },
  storage: diskStorage({
    destination: './uploads',
    filename: (req: any, file: Express.Multer.File, cb: any) => {
      const ext = extname(file.originalname).toLowerCase();
      const base =
        path
          .basename(file.originalname, extname(file.originalname))
          .replace(/[^a-zA-Z0-9_-]/g, '-')
          .slice(0, 40) || 'arrival';
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}-${base}${ext}`);
    },
  }),
};

@Controller('admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly rbac: RbacService,
  ) { }

  // Who am I, as far as the admin panel is concerned? Any logged-in user may
  // ask; customers just get isStaff: false. The frontend uses this to decide
  // what to show - the backend still checks every request on its own.
  @Authenticated()
  @Get('me')
  async getMyAccess(@Req() req) {
    const access = await this.rbac.getStaffAccess(Number(req.user.sub));
    if (!access) {
      return {
        id: Number(req.user.sub),
        email: req.user.email,
        isStaff: false,
        isOwner: false,
        role: null,
        permissions: [],
      };
    }
    return {
      id: access.userId,
      email: access.email,
      name: access.name,
      isStaff: true,
      isOwner: access.isOwner,
      role: access.role,
      permissions: access.permissions,
    };
  }

  // The permission catalog, grouped for the role editor.
  @RequirePermissions(P.ROLES_MANAGE)
  @Get('permissions')
  getPermissionCatalog() {
    return {
      groups: PERMISSION_GROUPS,
      ownerOnly: OWNER_ONLY_PERMISSIONS,
    };
  }

  //Login to account
  @Public()
  @Post('/signin')
  async signIn(@Body() myDto) {
    const res = await this.adminService.signIn(myDto);
    return res;
  }

  // Google login - verifies the caller's Firebase ID token server-side
  // (never trusts a client-supplied email/password) before issuing our JWT.
  @Public()
  @Post('google-signin')
  async googleSignIn(@Headers('authorization') authHeader: string) {
    return await this.adminService.googleSignIn(authHeader);
  }

  // Email/password login for an existing account, via a verified Firebase
  // ID token rather than a second, separately-stored password - see
  // AdminService.firebaseSignIn for why.
  @Public()
  @Post('firebase-signin')
  async firebaseSignIn(@Headers('authorization') authHeader: string) {
    return await this.adminService.firebaseSignIn(authHeader);
  }

  // Merge a guest's cart/order history into the real account they just
  // logged into or registered as - see AdminService.mergeGuestCart.
  // Both sides are checked: the target must be the caller's own, proven
  // account, and the source must be a guest cart. Otherwise anyone could
  // move a real customer's cart and orders into their own account.
  @UseGuards(CartOwnerGuard)
  @SelfGuarded()
  @Post('merge-guest-cart')
  async mergeGuestCart(
    @Req() req,
    @Body('guestEmail') guestEmail: string,
    @Body('realEmail') realEmail: string,
  ) {
    const proven = requireProvenEmail(req);
    if (normalizeEmail(realEmail) !== proven) {
      throw new ForbiddenException('Forbidden');
    }
    if (!isGuestCartEmail(guestEmail)) {
      throw new BadRequestException('Only a guest cart can be merged.');
    }
    return await this.adminService.mergeGuestCart(guestEmail, realEmail);
  }

  // customerlogin
  @Public()
  @Post('customer-login')
  @UsePipes(ValidationPipe)
  async customerLogin(@Body() myDto) {
    const response = await this.adminService.customerLogin(myDto);
    return response;
  }

  // send mail
  @Public()
  @Post('sendemail')
  sendEmail(@Body() mydata) {
    return this.adminService.sendEmail(mydata);
  }

  // otp
  @Public()
  @Post('send-otp')
  @UsePipes(ValidationPipe)
  async sendOtp(@Body() sendOtpDto) {
    const result = await this.adminService.checkEmailAndSendOTP(
      sendOtpDto.email,
    );
    return result;
  }

  // verify otp
  @Public()
  @Post('verify-otp')
  @UsePipes(ValidationPipe)
  async verifyOtp(@Body() verifyOtpDto) {
    return await this.adminService.verifyOtp(
      verifyOtpDto.email,
      verifyOtpDto.otp,
    );
  }

  // add banner
  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('add-banner')
  @UseInterceptors(
    FileInterceptor('filename', {
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, file.originalname + '-' + Date.now());
        },
      }),
    }),
  )
  addBanner(
    @Body() myDto,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 160000 }),
          new FileTypeValidator({ fileType: 'png|jpg|jpeg|' }),
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    myDto.filename = file.filename;
    return this.adminService.addBanner(myDto);
  }

  // get all banners
  @Public()
  @Get('all-banners')
  viewAllBanners() {
    return this.adminService.viewAllBanners();
  }

  // get banner by id
  @Public()
  @Get('banner-by-id/:id')
  viewBannerById(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.getBannerById(id);
  }

  // delete banner
  @RequirePermissions(P.CONTENT_MANAGE)
  @Delete('deleteBanner/:id')
  async deleteBanner(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.deleteBanner(id);
  }

  //update banner by id
  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('updateBanner/:id')
  @UsePipes(ValidationPipe)
  async updateBanner(@Param('id', ParseIntPipe) id: number, @Body() myDto) {
    await this.adminService.updateBanner(id, myDto);
  }

  // publish product
  @RequirePermissions(P.PRODUCTS_PUBLISH)
  @Put('publish-product/:id')
  async publishProduct(
    @Param('id') id: number,
    @Body('publishable') publishable: boolean,
  ): Promise<void> {
    return this.adminService.publishProduct(id, publishable);
  }

  // change banner image
  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('changeBannerImage/:id')
  @UseInterceptors(
    FileInterceptor('filename', {
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, file.originalname + '-' + Date.now());
        },
      }),
    }),
  )
  changeBannerImage(
    @Param('id') id,
    // @Body('file') filename,
    @UploadedFile() file: Express.Multer.File,
  ): object {
    return this.adminService.changeBannerImage(id, file.filename);
  }

  // add new buying
  @Public()
  @Post('add-to-buy')
  @UsePipes(ValidationPipe)
  createNewBuy(@Body() myDto: any) {
    return this.adminService.createNewBuy(myDto);
  }

  // create pathao order
  @RequirePermissions(P.ORDERS_COURIER)
  @Post('create-pathao-order')
  createOrder(@Body() orderData: any) {
    return this.adminService.createPathaoOrder(orderData);
  }

  // send message to customer
  @RequirePermissions(P.CUSTOMERS_CONTACT)
  @Post('send-message-to-customer')
  @UsePipes(ValidationPipe)
  sendMessageToCustomer(@Body() myDto: any) {
    return this.adminService.sendMessageToCustomer(myDto);
  }

  // update buying history
  @RequirePermissions(P.ORDERS_EDIT)
  @Patch('update-history/:token')
  updateBuyingHistory(
    @Param('token') tt: string,
    @Body() updates: { [key: string]: any },
  ) {
    return this.adminService.updateBuyingHistory(tt, updates);
  }

  // update role by id
  @RequirePermissions(P.ROLES_MANAGE)
  @Patch('update-role/:id')
  async updateRole(@Param('id', ParseIntPipe) id: number, @Body() dto) {
    return this.adminService.updateRoleById(id, dto);
  }

  // approve req
  @RequirePermissions(P.RETURNS_PROCESS)
  @Patch('approve-request')
  updateApproveReq(@Body() updateObj) {
    return this.adminService.updateApproveReq(updateObj.id);
  }

  // update product
  @RequirePermissions(P.PRODUCTS_EDIT)
  @Put('update-product/:id')
  @UseInterceptors(
    FileInterceptor('filename', {
      storage: diskStorage({
        destination: './uploads',
        filename: (req, file, cb) => {
          const baseName = file.originalname.replace(/\.[^/.]+$/, '');

          // make it lowercase and replace spaces/special chars with '-'
          const safeName = baseName.toLowerCase().replace(/[^a-z0-9]/g, '-');

          const ext = extname(file.originalname);
          const unique = Math.random().toString(16).slice(2, 8); // 6-char random

          cb(null, `${safeName}-${Date.now()}-${unique}${ext}`);
        },
      }),
    }),
  )
  async updateProduct(
    @Param('id') id,
    @Body() updateProductDto,
    @UploadedFile() filename?: Express.Multer.File,
  ) {
    try {
      // Call the service to update product
      const updatedProduct = await this.adminService.updateProduct(
        id,
        updateProductDto,
        filename,
      );
      return updatedProduct;
    } catch (error) {
      throw new BadRequestException('Product update failed.');
    }
  }

  // Shuffle category serial
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('shuffle-category')
  async shuffleCategorySerial(@Body() categoryDto) {
    try {
      // Call the service to update product
      const updatedProduct =
        await this.adminService.shuffleCategorySerial(categoryDto);
      return updatedProduct;
    } catch (error) {
      throw new BadRequestException('Product update failed.');
    }
  }

  // update an order's delivery status (admin order timeline)
  @RequirePermissions(P.ORDERS_UPDATE_STATUS)
  @Patch('update-buying-history-status-by-token/:token')
  async updateBuyingHistoryStatusByToken(
    @Param('token') token: string,
    @Body() updates: any,
  ) {
    return this.adminService.updateBuyingHistoryStatusByToken(token, updates);
  }

  // get buying histoy by id
  @Public()
  @Get('get-buying-history-by-token/:token')
  async getBuyingHistoryByToken(
    @Param('token') token,
    @Query('email') email: string,
    @Query('phone') phone: string,
  ) {
    const result = await this.adminService.getBuyingHistoryByToken(
      token,
      email,
      phone,
    );
    return result;
  }

  // get buying history by id
  @Public()
  @Get('get-buying-history-status-by-token/:token')
  async getBuyingHistoryStatusByToken(
    @Param('token') token,
    // @Query('email') email: string,
  ) {
    const result = await this.adminService.getBuyingHistoryStatusByToken(token);
    return result;
  }

  // add payment info
  @Public()
  @Post('/add-payment')
  @UseInterceptors(
    FileInterceptor('screenshot', {
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, Date.now() + file.originalname);
        },
      }),
    }),
  )
  addPaymentInfo(
    // @Param('token') token: string,
    @Body() PaymentDetails,
    @UploadedFile() file: Express.Multer.File,
  ) {
    PaymentDetails.screenshot = file?.filename;
    return this.adminService.addPaymentInfo(PaymentDetails);
  }

  // add courier info (saved after an admin places a Pathao order)
  @RequirePermissions(P.ORDERS_COURIER)
  @Post('/add-courier/:token')
  addCourierInfo(@Param('token') token: string, @Body() courierDetails) {
    return this.adminService.addCourierInfo(token, courierDetails);
  }

  // Pathao delivery-status webhook. Handles both the one-off
  // "webhook_integration" verification handshake sent from the merchant
  // dashboard and the ongoing signed order-status-update events.
  @Public()
  @Post('pathao-webhook')
  async pathaoWebhook(
    @Body() body: any,
    @Headers('x-pathao-signature') signature: string,
    @Res() res,
  ) {
    const result = await this.adminService.handlePathaoWebhook(
      body,
      signature,
    );

    if (result.type === 'handshake') {
      res.setHeader(
        'X-Pathao-Merchant-Webhook-Integration-Secret',
        result.secret,
      );
    }

    return res.status(202).json({ message: result.message || 'ok' });
  }

  // get all buying history
  // Requires either a verified admin JWT (sees everyone) or a verified
  // Firebase ID token (sees only that token's own email) - see
  // OrderAccessGuard. A caller with neither is rejected; guests without a
  // Firebase session use the per-order tracking-token flow instead.
  @UseGuards(OrderAccessGuard)
  @SelfGuarded()
  @Get('get-all-buying-history')
  getAllBuyingHistories(
    @Req() req,
    @Query('email') email: string,
    @Query('page') page = 1,
    @Query('limit') limit = 10,
    @Query('allItems') allItems = false,
  ) {
    // staff who may see every order (req.staff is set by OrderAccessGuard
    // only for a verified backend JWT)
    const isVerifiedAdmin = this.rbac.hasAllPermissions(req.staff, [
      P.ORDERS_VIEW,
    ]);
    return this.adminService.getAllBuyingHistories(
      isVerifiedAdmin ? email : req.verifiedEmail,
      Number(page),
      Number(limit),
      allItems,
      isVerifiedAdmin,
    );
  }

  // grouped/paginated order list for the admin order-management page
  // (returns { data, total, page, limit, totalPages } instead of a bare
  // array, so pagination and per-page counts are accurate)
  @RequirePermissions(P.ORDERS_VIEW)
  @Get('get-grouped-buying-history')
  getGroupedBuyingHistories(
    @Req() req,
    @Query('email') email: string,
    @Query('page') page = 1,
    @Query('limit') limit = 10,
    @Query('allItems') allItems: string | boolean = false,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('region') region?: string,
    @Query('hideCancelled') hideCancelled: string | boolean = false,
  ) {
    return this.adminService.getGroupedBuyingHistories(
      email,
      Number(page),
      Number(limit),
      allItems === 'true' || allItems === true,
      search,
      status,
      region,
      hideCancelled === 'true' || hideCancelled === true,
      true, // the route itself requires orders:view
    );
  }

  // aggregate stats for the admin dashboard (sales, orders, customers, monthly trend)
  @RequirePermissions(P.DASHBOARD_VIEW)
  @Get('dashboard-stats')
  async getDashboardStats(
    @Req() req,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const stats = await this.adminService.getDashboardStats(startDate, endDate);
    if (this.rbac.hasAllPermissions(req.staff, [P.FINANCE_VIEW])) return stats;

    // Without finance:view, money figures are withheld (null, not 0, so the
    // UI can tell "hidden" from "no sales"); counts stay visible.
    return {
      ...stats,
      totalSales: null,
      avgOrderValue: null,
      monthlyTrend: stats.monthlyTrend.map((m) => ({ ...m, sales: null })),
    };
  }

  // new orders / customization requests / pending cancel-return requests,
  // for the admin sidebar badges (polled by the admin client - keep it cheap).
  // Any staff member may poll it, but only sees counts for areas they can open.
  @StaffOnly()
  @Get('badge-counts')
  async getAdminBadgeCounts(@Req() req) {
    const counts = await this.adminService.getAdminBadgeCounts();
    const can = (p) => this.rbac.hasAllPermissions(req.staff, [p]);
    return {
      newOrders: can(P.ORDERS_VIEW) ? counts.newOrders : 0,
      newCustomizations: can(P.CUSTOMIZATIONS_VIEW)
        ? counts.newCustomizations
        : 0,
      pendingRequests: can(P.RETURNS_VIEW) ? counts.pendingRequests : 0,
    };
  }

  // get specific order
  @RequirePermissions(P.ORDERS_VIEW)
  @Get('order-group/:historyId')
  async getOrderGroup(@Param('historyId') historyId: string) {
    return this.adminService.getOrderGroupByHistoryId(historyId);
  }

  // update the single admin note for an order
  @RequirePermissions(P.ORDERS_EDIT)
  @Patch('order-note/:historyId')
  async updateOrderNote(
    @Param('historyId', ParseIntPipe) historyId: number,
    @Body('note') note: string,
  ) {
    return this.adminService.updateOrderNote(historyId, note);
  }

  // get all customers / users
  @RequirePermissions(P.CUSTOMERS_VIEW)
  @Get('get-all-users')
  getAllUsers() {
    return this.adminService.getAllUsers();
  }

  // get all roles
  @RequireAnyPermission(P.ROLES_MANAGE, P.STAFF_VIEW)
  @Get('get-all-roles')
  getAllRoles() {
    return this.adminService.getAllRoles();
  }

  // add new cart
  @Public()
  @Post('add-to-cart')
  @UsePipes(ValidationPipe)
  async createNewCart(@Body() myDto) {
    const response = await this.adminService.createNewCart(myDto);
    return response;
  }

  // add new wish
  @Public()
  @Post('add-Wish')
  @UsePipes(ValidationPipe)
  createNewWish(@Body() myDto) {
    return this.adminService.createNewWish(myDto);
  }

  // remove wish list item
  @Public()
  @Delete('remove-wish/:wishId')
  // @UsePipes(ValidationPipe)
  removeWish(@Param('wishId') wishId: number) {
    return this.adminService.removeWish(wishId);
  }

  // change the quantity of an item still in the cart
  @Public()
  @Put('update-cart-quantity/:uniqueId')
  updateCartQuantity(
    @Param('uniqueId') uniqueId: string,
    @Body() body: { email?: string; quantity?: number },
  ) {
    return this.adminService.updateCartQuantity(
      uniqueId,
      body?.email,
      body?.quantity,
    );
  }

  // delete a cart
  @Public()
  @Delete('delete-cart/:uniqueId')
  deleteCartItem(@Param('uniqueId') id) {
    return this.adminService.deleteCartItem(id);
  }

  // delete history
  @RequirePermissions(P.ORDERS_DELETE)
  @Put('delete-history/:id')
  deleteHistory(@Param('id') id) {
    return this.adminService.deleteHistory(id);
  }

  // delete several of the caller's own cart items
  @Public()
  @Delete('delete-carts')
  deleteCarts(@Body() myDto) {
    return this.adminService.deleteCarts(myDto?.checkedItems, myDto?.email);
  }

  // a customer's (or guest's) own cart - never anyone else's. A real
  // account's cart needs a token proving that email; a guest cart is
  // reachable by its unguessable guest email (see CartOwnerGuard).
  @UseGuards(CartOwnerGuard)
  @SelfGuarded()
  @Get('get-all-carts')
  getAllCarts(@Req() req, @Query('email') email: string) {
    assertCartOwner(req, email);
    return this.adminService.getAllCarts(email);
  }

  // every customer's cart, for the admin "All Carts" page
  @RequirePermissions(P.CUSTOMERS_VIEW)
  @Get('admin-all-carts')
  getAllCartsForAdmin() {
    return this.adminService.getAllCartsForAdmin();
  }

  // view category
  @Public()
  @Get('view-product-categories')
  async viewProductCategories() {
    const result = await this.adminService.viewProductCategories();
    return result;
  }

  // view popular items
  @Public()
  @Get('view-popular-items')
  async viewPopularItems() {
    const result = await this.adminService.viewPopularItems();
    return result;
  }

  // view new arrivals
  @Public()
  @Get('view-new-arrivals')
  async viewNewArrivals() {
    const result = await this.adminService.viewNewArrivals();
    return result;
  }

  // home page sections (storefront feed)
  @Public()
  @Get('view-home-sections')
  viewHomeSections() {
    return this.adminService.viewHomeSections();
  }

  // home page sections (admin editor: includes hidden/empty sections)
  @RequirePermissions(P.CONTENT_MANAGE)
  @Get('manage-home-sections')
  manageHomeSections() {
    return this.adminService.manageHomeSections();
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('home-sections')
  saveHomeSections(@Body() body: { sections: any }) {
    return this.adminService.saveHomeSections(body?.sections);
  }

  // view active pop up
  @Public()
  @Get('view-active-pop-up')
  async viewActivePopUp() {
    const result = await this.adminService.viewActivePopUp();
    return result;
  }

  // view all pop up
  @Public()
  @Get('view-all-pop-up')
  async viewAllPopUp() {
    const result = await this.adminService.viewAllPopUp();
    return result;
  }

  // view genders
  @Public()
  @Get('view-genders')
  async viewGenders() {
    const result = await this.adminService.viewGenders();
    return result;
  }

  // view cancellation or return requests (admin)
  @RequirePermissions(P.RETURNS_VIEW)
  @Get('view-cancellation-or-return-requests')
  async viewRequests() {
    return this.adminService.viewRequests();
  }

  // view all sub sub category
  @Public()
  @Get('view-product-sub-sub-categories')
  async viewAllProductSubSubCategories() {
    const result = await this.adminService.viewAllProductSubSubCategories();
    return result;
  }

  // view all colors
  @Public()
  @Get('view-colors')
  async viewColors() {
    const result = await this.adminService.viewColors();
    return result;
  }

  // view all fabrics
  @Public()
  @Get('view-fabrics')
  async viewFabrics() {
    const result = await this.adminService.viewFabrics();
    return result;
  }

  // view category
  @Public()
  @Get('view-product-sub-categories')
  async viewAllProductSubCategories() {
    const result = await this.adminService.viewAllProductSubCategories();
    return result;
  }

  // view sub category by category
  @Public()
  @Get('view-product-sub-category/:id')
  viewProductSubCategories(@Param('id') id: number) {
    return this.adminService.viewProductSubCategories(id);
  }

  // view sub sub-category by category
  @Public()
  @Get('view-product-sub-sub-category/:catId')
  viewProductSubSubCategories(@Param('catId') catId: number) {
    return this.adminService.viewProductSubSubCategories(catId);
  }

  // check if wished
  @Public()
  @Get('check-wish-by-user-and-product')
  checkIfWished(
    @Query('customerEmail') customerEmail: string,
    @Query('productId') productId: number,
  ) {
    return this.adminService.checkIfWished(productId, customerEmail);
  }

  // get sub category by id
  @Public()
  @Get('get-sub-sub-cat-by-id/:id')
  getSubCatById(@Param('id') id: number) {
    return this.adminService.getSubSubCategoryById(id);
  }

  // get sub category by id
  @Public()
  @Get('get-ft-photo-by-product-id/:id')
  getProductFtImage(@Param('id') id: number) {
    return this.adminService.getProductFtImage(id);
  }

  // get category by id
  @Public()
  @Get('getCategoryById/:id')
  @UsePipes(ValidationPipe)
  getCategoryById(@Param('id') id) {
    return this.adminService.getCategoryByName(id);
  }

  // get products by category id
  @Public()
  @Get('get-product-by-cat/:name')
  @UsePipes(ValidationPipe)
  getProductByCat(@Param('name') name) {
    return this.adminService.getProductByCat(name);
  }

  // get products by sub sub category id
  @Public()
  @Get('get-product-by-sub-sub-cat/:id')
  @UsePipes(ValidationPipe)
  getProductBySubSubCatId(@Param('id') id) {
    return this.adminService.getPublishableProductsBySubSubCatId(id);
  }

  // get user by email
  // Used to prefill a returning customer's saved checkout details. Must
  // never look up an email the caller merely names in the URL - only the
  // verified Firebase token's own email, or anyone could read anyone
  // else's name/address/phone by guessing their email.
  @UseGuards(FirebaseAuthGuard)
  @SelfGuarded()
  @Get('get-user-by-email/:email')
  @UsePipes(ValidationPipe)
  getUserByEmail(@Req() req) {
    return this.adminService.getUserByEmail(req.verifiedEmail);
  }

  //update category by id
  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('updateCategory/:id')
  @UsePipes(ValidationPipe)
  async updateCategory(@Param('id', ParseIntPipe) id: number, @Body() myDto) {
    await this.adminService.updateCategory(id, myDto);
  }

  //update category by id
  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('updateSubCategory/:id')
  @UsePipes(ValidationPipe)
  async updateSubCategory(
    @Param('id', ParseIntPipe) id: number,
    @Body() myDto,
  ) {
    await this.adminService.updateSubCategory(id, myDto);
  }

  //update product type name
  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('update-product-type-name/:id')
  @UsePipes(ValidationPipe)
  async updateProductTypeName(
    @Param('id', ParseIntPipe) id: number,
    @Body() myDto,
  ) {
    await this.adminService.updateProductTypeName(id, myDto);
  }

  // update customization request
  @RequirePermissions(P.CUSTOMIZATIONS_MANAGE)
  @Put('update-customization-request/:id')
  updateCustomReq(@Param('id') id: string, @Body() mydata) {
    return this.adminService.updateCustomReq(id, mydata);
  }

  //update active pop up
  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('update-active-pop-up/:id')
  // @UsePipes(ValidationPipe)
  async updateActivePop(
    @Param('id') id: number,
    // @Body() myDto,
  ) {
    return this.adminService.updateActivePop(id);
  }

  //update sub sub category by id
  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('update-sub-sub-category/:id')
  @UseInterceptors(
    FileInterceptor('myFile', {
      storage: diskStorage({
        destination: './uploads',
        filename: (req, file, cb) => {
          const baseName = file.originalname.replace(/\.[^/.]+$/, '');

          // make it lowercase and replace spaces/special chars with '-'
          const safeName = baseName.toLowerCase().replace(/[^a-z0-9]/g, '-');

          const ext = extname(file.originalname);
          const unique = Math.random().toString(16).slice(2, 8); // 6-char random

          cb(null, `${safeName}-${Date.now()}-${unique}${ext}`);
        },
      }),
    }),
  )
  // @UsePipes(ValidationPipe)
  async updateSubSubCategory(
    @Param('id', ParseIntPipe) id: number,
    // @Body() myDto,
    @UploadedFile() myFile: Express.Multer.File, // Add this to handle the file
  ) {
    await this.adminService.updateSubSubCategory(id, myFile.filename);
  }

  // update user address
  // Must only ever update the address of the user matching the verified
  // Firebase token, never any id the caller happens to name in the URL -
  // see updateUserAddress in the service for the ownership check.
  @UseGuards(FirebaseAuthGuard)
  @SelfGuarded()
  @Put('update-user-address/:id')
  async updateUserAddress(
    @Req() req,
    @Param('id') id: number,
    @Body() updateAddressDto,
  ) {
    return this.adminService.updateUserAddress(
      id,
      updateAddressDto,
      req.verifiedEmail,
    );
  }

  // add new category
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-category')
  @UsePipes(ValidationPipe)
  createNewCategory(@Body() myDto) {
    return this.adminService.createNewCategory(myDto);
  }

  // add new payment method
  @RequirePermissions(P.PAYMENT_METHODS_MANAGE)
  @Post('add-payment-method')
  @UsePipes(ValidationPipe)
  createPaymentMethod(@Body() myDto) {
    return this.adminService.createPaymentMethod(myDto);
  }

  // increase product view
  @Public()
  @Post('increase-product-view/:id')
  @UsePipes(ValidationPipe)
  increaseProductView(@Param('id') id: number, @Query('email') email: string) {
    return this.adminService.increaseProductView(id, email);
  }

  // sync view count
  @RequirePermissions(P.SYSTEM_SYNC)
  @Get('sync-view-count')
  syncViewCount() {
    return this.adminService.syncViewCount();
  }

  // sync sales count
  @RequirePermissions(P.SYSTEM_SYNC)
  @Put('sync-sales-count')
  syncSalesCount() {
    return this.adminService.syncSalesCount();
  }

  // apply +/- stock changes to a product's size/category rows
  @RequirePermissions(P.INVENTORY_UPDATE)
  @Put('update-product-stock/:id')
  updateProductStock(
    @Param('id', ParseIntPipe) id: number,
    @Body('stockChanges') stockChanges: Record<string, number>,
  ) {
    return this.adminService.updateProductStock(id, stockChanges);
  }

  // add new sub-category
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-subCategory')
  @UsePipes(ValidationPipe)
  createNewSubCategory(@Body() myDto) {
    return this.adminService.createNewSubCategory(myDto);
  }

  // add new sub-sub-category
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-sub-subCategory')
  @UsePipes(ValidationPipe)
  createNewSubSubCategory(@Body() myDto) {
    return this.adminService.createNewSubSubCategory(myDto);
  }

  // confirm of cancellation
  @Public()
  @Post('confirm-return-or-cancellation')
  async confirmReturnOrCancellation(
    @Body('selectedProducts') selectedProducts: string[],
    @Body('reason') reason: string,
    @Body('token') token: string,
    @Body('email') email: string,
    @Body('phone') phone: string,
  ) {
    return await this.adminService.confirmReturnOrCancellation(
      selectedProducts,
      reason,
      token,
      email,
      phone,
    );
  }

  // change category image
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('changeCategoryImage/:id')
  @UseInterceptors(
    FileInterceptor('filename', {
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, Date.now() + file.originalname);
        },
      }),
    }),
  )
  changeCategoryImage(
    @Param('id') id,
    // @Body('file') filename,
    @UploadedFile() file: Express.Multer.File,
  ): object {
    return this.adminService.changeCategoryImage(id, file.filename);
  }

  // add new coupon
  @RequirePermissions(P.COUPONS_MANAGE)
  @Post('add-coupon')
  @UsePipes(ValidationPipe)
  createNewCoupon(@Body() myDto: CouponForm) {
    return this.adminService.createNewCoupon(myDto);
  }

  // add new color
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-color')
  @UsePipes(ValidationPipe)
  createNewColor(@Body() myDto) {
    return this.adminService.createNewColor(myDto);
  }

  // get all coupons
  @RequirePermissions(P.COUPONS_VIEW)
  @Get('get-coupons')
  getAllCoupons() {
    return this.adminService.getAllCoupons();
  }

  // get particular coupon
  @RequirePermissions(P.COUPONS_VIEW)
  @Get('get-coupons/:id')
  getParticularCoupon(@Param('id') id: number) {
    return this.adminService.getParticularCoupon(id);
  }

  // disable coupon
  @RequirePermissions(P.COUPONS_MANAGE)
  @Patch('disable-coupon/:id')
  disableCoupon(@Param('id') id: number) {
    return this.adminService.disableCoupon(id);
  }

  // disable sub category
  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('disable-or-enable-sub-category/:id')
  disableSubSubCategory(@Param('id') id: number) {
    return this.adminService.disableSubSubCategory(id);
  }

  // get all delivery status
  @RequirePermissions(P.ORDERS_VIEW)
  @Get('get-all-delivery-status')
  getAllDeliveryStatus() {
    return this.adminService.getAllDeliveryStatus();
  }

  // get all payment methods
  @RequireAnyPermission(P.ORDERS_VIEW, P.PAYMENTS_VIEW, P.PAYMENT_METHODS_MANAGE)
  @Get('get-all-payment-methods')
  getAllPaymentMethod() {
    return this.adminService.getAllPaymentMethod();
  }

  //logout
  @Authenticated()
  @Post('logout')
  async logout(@Req() req: any) {
    // Blacklist until the token's OWN expiry (its `exp` claim), not a fixed
    // window - see AdminService.addToBlacklist.
    // Every token is signed with expiresIn: '7d', so `exp` is always set; the
    // fallback only guards against a malformed payload turning logout into a 500.
    const exp =
      Number(req.user?.exp) || Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    await this.adminService.addToBlacklist(req.user.jti, exp);

    return { message: 'Logged out successfully' };
  }

  // create new account
  @RequirePermissions(P.STAFF_MANAGE)
  @Post('create')
  createUser(@Body() myDto) {
    return this.adminService.createUser(myDto);
  }

  // create new role
  @RequirePermissions(P.ROLES_MANAGE)
  @Post('create-role')
  createNewRole(@Body() myDto) {
    return this.adminService.createNewRole(myDto);
  }

  // generate product ids
  @RequirePermissions(P.SYSTEM_SYNC)
  @Put('generate-product-ids')
  generateProductIds() {
    return this.adminService.generateProductIds();
  }

  // view all product
  @Public()
  @Get('view-all-products')
  viewAllProducts(@Query('filter') query: any) {
    return this.adminService.viewAllProducts(query && query);
  }

  // view related products
  @Public()
  @Get('related-products')
  viewRelatedProducts(
    @Query('category') category: number,
    @Query('exclude') excludeId: number,
  ) {
    return this.adminService.viewRelatedProducts(category, excludeId);
  }

  // get product by search query
  @Public()
  @Get('search-products')
  async getProductByQuery(@Query('q') searchQuery: string) {
    const products = await this.adminService.getProductByQuery(searchQuery);
    return products;
  }

  // get product by search query for search bar
  @Public()
  @Get('search-bar-products')
  async getLessProductByQuery(@Query('q') searchQuery: string) {
    const products = await this.adminService.getLessProductByQuery(searchQuery);
    return products;
  }

  // view size
  @Public()
  @Get('view-product-sizes')
  viewProductSizes() {
    return this.adminService.viewProductSizes();
  }

  // view all views
  @Public()
  @Get('view-all-products-views')
  viewAllProductsViews() {
    return this.adminService.viewAllProductsViews();
  }

  // get product by id
  @Public()
  @Get('get-product-by-id/:id')
  @UsePipes(ValidationPipe)
  async getProductById(@Param('id') id) {
    const result = await this.adminService.getProductById(id);
    return result;
  }

  // delete product by id
  @RequirePermissions(P.PRODUCTS_DELETE)
  @Delete('delete-product/:id')
  async deleteProductById(@Param('id') id: number) {
    return this.adminService.deleteProductById(id);
  }

  // delete customization request
  @RequirePermissions(P.CUSTOMIZATIONS_DELETE)
  @Delete('delete-customization-request/:id')
  async deleteCustomizationReq(@Param('id') id: number) {
    return await this.adminService.deleteCustomizationReq(id);
  }

  // delete role by id
  @RequirePermissions(P.ROLES_MANAGE)
  @Delete('delete-role/:id')
  async deleteRoleById(@Param('id') id: number) {
    return this.adminService.deleteRoleById(id);
  }

  // delete product type or sub sub category by id
  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('delete-product-type/:id')
  async deleteProductTypeById(@Param('id') id: number) {
    return this.adminService.deleteProductTypeById(id);
  }

  // delete category by id
  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('delete-category/:id')
  async deleteCategoryById(@Param('id') id: number) {
    return this.adminService.deleteCategoryById(id);
  }

  // delete sub category by id
  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('delete-sub-category/:id')
  async deleteSubCategoryById(@Param('id') id: number) {
    return this.adminService.deleteSubCategoryById(id);
  }

  // delete size by id
  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('deleteSize/:id')
  async deleteSizeById(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.deleteSizeById(id);
  }

  // add new size
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-size')
  @UsePipes(ValidationPipe)
  createNewSize(@Body() myDto) {
    return this.adminService.createNewSize(myDto);
  }

  // add new fabric
  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('add-fabric')
  @UsePipes(ValidationPipe)
  createNewFabric(@Body() myDto) {
    return this.adminService.createNewFabric(myDto);
  }

  //add new product/create new product
  @RequirePermissions(P.PRODUCTS_CREATE)
  @Post('/add-product')
  @UseInterceptors(
    FileInterceptor('myfile', {
      fileFilter: (req, file, cb) => {
        if (file.originalname.match(/^.*\.(jpg|webp|png|jpeg|gif)$/))
          cb(null, true);
        else {
          cb(new MulterError('LIMIT_UNEXPECTED_FILE', 'myfile'), false);
        }
      },
      limits: { fileSize: 30000000 },
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, Date.now() + file.originalname);
        },
      }),
    }),
  )
  @UsePipes(new ValidationPipe())
  addProductFunc(
    @Body() mydata,
    @UploadedFile() imageobj: Express.Multer.File,
  ) {
    mydata.filename = imageobj.filename;
    return this.adminService.createNewProduct(mydata);
  }

  // send customization request
  @Public()
  @Post('send-customize-tee-request')
  @UseInterceptors(
    FileInterceptor('previewImage', {
      fileFilter: (req, file, cb) => {
        if (file.originalname.match(/^.*\.(jpg|webp|png|jpeg|gif)$/))
          cb(null, true);
        else {
          cb(new MulterError('LIMIT_UNEXPECTED_FILE', 'previewImage'), false);
        }
      },
      limits: { fileSize: 30000000 },
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          const fileExtension = file.mimetype.split('/')[1];
          const fileName = `custom-${Date.now()}.${fileExtension}`;
          cb(null, fileName);
        },
      }),
    }),
  )
  // @UsePipes(new ValidationPipe())
  async sendCustomizeTeeRequest(
    @Body() designData: any, // Body data
    @UploadedFile() imageobj: Express.Multer.File, // Uploaded file
  ) {
    try {
      // Check if imageobj is undefined or null
      if (!imageobj) {
        throw new Error('No file uploaded');
      }

      // Add the filename to designData
      designData.previewImage = imageobj.filename;

      // Call the service to handle the design request
      return await this.adminService.handleDesignRequest(designData);
    } catch (error) {
      console.error('Error while sending request:', error.message);
      throw new Error('Error while sending the request');
    }
  }

  // send text customization element
  @Public()
  @Post('customized-text-element/:id')
  async getCustomTextElement(@Param('id') id: number, @Body() textData) {
    try {
      // Call the service to handle the design request
      return await this.adminService.handleCustomTextElement(textData, id);
    } catch (error) {
      console.error('Error while sending request:', error.message);
      throw new Error('Error while sending the request');
    }
  }

  // send image customization element
  @Public()
  @Post('customized-image-element/:id')
  @UseInterceptors(
    FileInterceptor('image', {
      fileFilter: (req, file, cb) => {
        if (file.originalname.match(/^.*\.(jpg|webp|png|jpeg|gif)$/))
          cb(null, true);
        else {
          cb(new MulterError('LIMIT_UNEXPECTED_FILE', 'image'), false);
        }
      },
      limits: { fileSize: 30000000 },
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          const fileExtension = file.mimetype.split('/')[1];
          const fileName = `custom-image-${Date.now()}.${fileExtension}`;
          cb(null, fileName);
        },
      }),
    }),
  )
  async getCustomImageElement(
    @Param('id') id: number,
    @Body() imageData,
    @UploadedFile() imageobj: Express.Multer.File, // Uploaded file
  ) {
    try {
      imageData.filename = imageobj.filename;
      // Call the service to handle the design request
      return await this.adminService.handleCustomImageElement(imageData, id);
    } catch (error) {
      console.error('Error while sending request:', error?.message || "");
      throw new Error('Error while sending the request');
    }
  }

  // get all customization requests
  // Same identity rule as get-all-buying-history: a verified admin JWT sees
  // everyone's requests, a verified Firebase ID token sees only its own
  // email's requests - never derived from the query string.
  @UseGuards(OrderAccessGuard)
  @SelfGuarded()
  @Get('get-all-customization-requests')
  async getAllCustomizationRequests(
    @Req() req,
    @Query() mydto: { email: string; id: string },
  ) {
    try {
      // staff who may see every customization request (req.staff is set by
      // OrderAccessGuard only for a verified backend JWT)
      const isVerifiedAdmin = this.rbac.hasAllPermissions(req.staff, [
        P.CUSTOMIZATIONS_VIEW,
      ]);
      const result = await this.adminService.getAllCustomizationRequests(
        isVerifiedAdmin ? mydto.email : req.verifiedEmail,
        mydto.id,
        isVerifiedAdmin,
      );
      return result; // Make sure to return the data properly
    } catch (error) {
      console.error('Error getting request:', error?.message || "");
      if (error instanceof HttpException) {
        throw error;
      }
      throw new Error('Error getting the request');
    }
  }

  // update discount
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Put('update-discount')
  updateDiscount(@Body() mydata) {
    return this.adminService.updateDiscount(mydata);
  }

  //add new arrivals
  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('/add-new-arrivals')
  @UseInterceptors(FileInterceptor('filename', arrivalImageUpload))
  addNewArrivals(
    @Body() mydata,
    @UploadedFile() imageobj?: Express.Multer.File,
  ) {
    if (!imageobj) {
      throw new HttpException('An image is required', HttpStatus.BAD_REQUEST);
    }
    mydata.filename = imageobj.filename;
    return this.adminService.addNewArrivals(mydata);
  }

  // edit an active arrival; the image is optional
  @RequirePermissions(P.CONTENT_MANAGE)
  @Patch('update-new-arrival/:id')
  @UseInterceptors(FileInterceptor('filename', arrivalImageUpload))
  updateNewArrival(
    @Param('id', ParseIntPipe) id: number,
    @Body() mydata,
    @UploadedFile() imageobj?: Express.Multer.File,
  ) {
    return this.adminService.updateNewArrival(id, mydata, imageobj?.filename);
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Patch('discontinue-new-arrival/:id')
  async discontinueNewArrival(@Param('id', ParseIntPipe) id: number) {
    return this.adminService.discontinueNewArrival(id);
  }

  //add pop up
  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('/add-new-pop-up')
  @UseInterceptors(
    FileInterceptor('filename', {
      fileFilter: (req, file, cb) => {
        if (file.originalname.match(/^.*\.(jpg|webp|png|jpeg|gif)$/))
          cb(null, true);
        else {
          cb(new MulterError('LIMIT_UNEXPECTED_FILE', 'filename'), false);
        }
      },
      limits: { fileSize: 30000000 },
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, file.originalname + '-' + Date.now());
        },
      }),
    }),
  )
  @UsePipes(new ValidationPipe())
  addNewPopUp(@Body() mydata, @UploadedFile() imageobj: Express.Multer.File) {
    mydata.filename = imageobj.filename;
    return this.adminService.addNewPopUp(mydata);
  }

  // product pictures add
  @RequireAnyPermission(P.PRODUCTS_CREATE, P.PRODUCTS_EDIT)
  @Post('/add-product-pictures')
  @UseInterceptors(
    FilesInterceptor('myfiles', 10, {
      fileFilter: (req, file, cb) => {
        if (file.originalname.match(/\.(jpg|jpeg|png|gif|webp)$/)) {
          cb(null, true);
        } else {
          cb(new Error('Unsupported file type'), false);
        }
      },
      storage: diskStorage({
        destination: './uploads',
        filename: (req, file, cb) => {
          // take base name without extension
          const baseName = file.originalname.replace(/\.[^/.]+$/, '');

          // make it lowercase and replace spaces/special chars with '-'
          const safeName = baseName.toLowerCase().replace(/[^a-z0-9]/g, '-');

          const ext = extname(file.originalname);
          const unique = Math.random().toString(16).slice(2, 8); // 6-char random

          cb(null, `${safeName}-${Date.now()}-${unique}${ext}`);
        },
      }),
    }),
  )
  async addProductPictures(@UploadedFiles() files, @Body() mydata) {
    const filenames = files.map((file) => file.filename);
    mydata.filenames = filenames; // Assuming your service method expects an array of filenames
    return this.adminService.addProductPictures(mydata);
  }

  // update product pictures
  @RequirePermissions(P.PRODUCTS_EDIT)
  @Post('/update-product-pictures')
  @UseInterceptors(
    FilesInterceptor('myfiles', 10, {
      fileFilter: (req, file, cb) => {
        if (file.mimetype.match(/^image\/(jpeg|png|gif|webp)$/)) {
          //bug fix: before it was originalname and not working, now working
          cb(null, true);
        } else {
          cb(new Error('Unsupported file type'), false);
        }
      },
      storage: diskStorage({
        destination: './uploads',
        filename: (req, file, cb) => {
          // take base name without extension
          const baseName = file.originalname.replace(/\.[^/.]+$/, '');

          // make it lowercase and replace spaces/special chars with '-'
          const safeName = baseName.toLowerCase().replace(/[^a-z0-9]/g, '-');

          const ext = extname(file.originalname);
          const unique = Math.random().toString(16).slice(2, 8); // 6-char random

          cb(null, `${safeName}-${Date.now()}-${unique}${ext}`);
        },
      }),
    }),
  )
  async updateProductPictures(@UploadedFiles() files, @Body() mydata) {
    const filenames = files.map((file) => file.filename);
    mydata.filenames = filenames;
    return this.adminService.updateProductPictures(mydata);
  }

  // update admin profile
  // Must only ever update the caller's own admin record - never whatever
  // email happens to be in the request body, or anyone could overwrite
  // another admin's profile (including their password) with no login at all.
  @StaffOnly()
  @Put('/updateProfile')
  @UseInterceptors(
    FileInterceptor('filename', {
      storage: diskStorage({
        destination: './uploads',
        filename: function (req, file, cb) {
          cb(null, file.originalname + '-' + Date.now());
        },
      }),
    }),
  )
  updateAdmin(
    @Req() req,
    @Body() myDto: AdminForm,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 160000 }),
          new FileTypeValidator({ fileType: 'png|jpg|jpeg|' }),
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    return this.adminService.updateAdmin(myDto, req.user.email);
  }

  // check admin
  @StaffOnly()
  @Get('/checkIfAdmin')
  isAdminCheck() {
    return { isAdmin: true };
  }

  // get wishlist
  @Public()
  @Get('get-wish-by-user/:email')
  async getWishByUser(@Param('email') email: string) {
    const res = await this.adminService.getWishByUser(email);
    return res;
  }

  // get all images compressed
  @Public()
  @Get('/get-all-images-compressed')
  async getImagesCompressed() {
    const res = await this.adminService.getImagesCompressed();
    return res;
  }

  // get image by name
  @Public()
  @Get('/getimage/*')
  getImages(@Req() req, @Res() res) {
    const filePath = req.params[0]; // gets the path after /getimage/
    res.sendFile(filePath, { root: './uploads' });
  }

  // fraud check
  @Public()
  @Post('fraud-check')
  async fraudCheck(@Body('phone') phone: string) {
    return this.adminService.fraudCheck(phone);
  }

  // cloudinary images
  @RequireAnyPermission(P.PRODUCTS_CREATE, P.PRODUCTS_EDIT, P.CONTENT_MANAGE, P.CATALOG_MANAGE)
  @Get('cloudinary-signature')
  getCloudinarySignature() {
    const timestamp = Math.round(Date.now() / 1000);

    const signature = cloudinary.utils.api_sign_request(
      {
        timestamp,
        folder: 'products',
      },
      process.env.CLOUDINARY_API_SECRET!,
    );

    return {
      signature,
      timestamp,
      apiKey: process.env.CLOUDINARY_API_KEY,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME,
      folder: 'products',
    };
  }
}