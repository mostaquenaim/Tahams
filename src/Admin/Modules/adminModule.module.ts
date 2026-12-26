/* eslint-disable prettier/prettier */
import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { AdminController } from "../Controllers/admin.controller"
import { AdminEntity } from "../Entities/admin.entity";
import { AdminService } from "../Services/admin.service"
import { UserEntity } from "src/Global/Entities/user.entity";
import { ProductEntity } from "src/Global/Entities/product.entity";
import { BannerEntity } from "src/Global/Entities/banner.entity";
import { CategoryEntity } from "src/Global/Entities/category.entity";
import { SizeEntity } from "src/Global/Entities/size.entity";
import { BuyingHistoryEntity } from "src/Global/Entities/buyingHistory.entity";
import { ColorEntity } from "src/Global/Entities/colors.entity";
import { CartsEntity } from "src/Global/Entities/cart.entity";
import { CouponEntity } from "src/Global/Entities/coupon.entity";
import { DeliveryStatusEntity } from "src/Global/Entities/deliveryStatus.entity";
import { ProductPictureEntity } from "src/Global/Entities/product-pictures.entity";
import { PartnerEntity } from "src/Global/Entities/partner.entity";
import { SubCategoryEntity } from "src/Global/Entities/subCategory.entity";
import { WishEntity } from "src/Global/Entities/wish.entity";
import { EmployeeEntity } from "src/Employee/Entities/employee.entity";
import { PaymentMethodEntity } from "src/Global/Entities/paymentMethod.entity";
import { SubSubCategoryEntity } from "src/Global/Entities/subSubCategory.entity";
import { ColorSizeEntity } from "src/Global/Entities/color-size-combined.entity";
import { PaymentInfo } from "src/Global/Entities/paymentInfo.entity";
import { FabricEntity } from "src/Global/Entities/fabrics.entity";
import { ProductSizeCategoryEntity } from "src/Global/Entities/productSizeCategory.entity";
import { OtpEntity } from "src/Global/Entities/otp.entity";
// Load environment variables
import { ViewProductEntity } from "src/Global/Entities/viewProduct.entity";
import { ReturnEntity } from "src/Global/Entities/return.entity";
import { GenderEntity } from "src/Global/Entities/gender.entity";
import { UnreadMessageEntity } from "src/Global/Entities/unreadMessage.entity";
import { MessageEntity } from "src/Global/Entities/messages.entity";
import { NewArrivalEntity } from "src/Global/Entities/new-arrival.entity";
import { HomeSectionEntity } from "src/Global/Entities/home-section.entity";
import { PopUpEntity } from "src/Global/Entities/pop-up.entity";
import { PopUpsController } from "../pop-ups/pop-ups.controller";
import { PopUpsService } from "../pop-ups/pop-ups.service";
import { JwtModule } from "@nestjs/jwt";
import { BlacklistToken } from "src/Global/Entities/blacklist-token.entity";
import { PassportModule } from "@nestjs/passport";
import { OrderAccessGuard } from "../Guards/order-access.guard";
import { CartOwnerGuard } from "../Guards/cart-owner.guard";
import { FirebaseAuthGuard } from "../Guards/firebase-auth.guard";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { JwtStrategy } from "../strategies/jwt.strategy";
import { RoleEntity } from "src/Global/Entities/roles.entity";
import { CustomizationRequestEntity } from "src/Global/Entities/customization-request.entity";
import { CustomImgElement } from "src/Global/Entities/custom-img-element";
import { CustomTextElement } from "src/Global/Entities/custom-text-element";
import { CourierInfo } from "src/Global/Entities/courier-info.entity";
import { ActivityEntity } from "src/Global/Entities/activity.entity";
import { CustomerActivityEntity } from "src/Global/Entities/customer-activity.entity";
import { RolePermissionEntity } from "src/Global/Entities/role-permission.entity";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { RbacService } from "src/Rbac/rbac.service";
import { AccessPolicyGuard } from "src/Rbac/access-policy.guard";
import { AuditLogEntity } from "src/Global/Entities/audit-log.entity";
import { AuditService } from "src/Rbac/audit.service";
import { AuditInterceptor } from "src/Rbac/audit.interceptor";
import { StaffService } from "src/Rbac/staff.service";
import { RbacController } from "src/Rbac/rbac.controller";
import { DiscountController } from "../Controllers/discount.controller";
import { AttributesController } from "../attributes/attributes.controller";
import { AttributesService } from "../attributes/attributes.service";
import { ProductDiscountService } from "../Services/product-discount.service";
import { SiteSettingEntity } from "src/Global/Entities/site-setting.entity";
import { SiteSettingsController } from "../site-settings/site-settings.controller";
import { SiteSettingsService } from "../site-settings/site-settings.service";
import { PaymentMethodsController } from "../payment-methods/payment-methods.controller";
import { PaymentMethodsService } from "../payment-methods/payment-methods.service";
import { ProductColorEntity } from "src/Global/Entities/product-color.entity";
import { ProductVariantEntity } from "src/Global/Entities/product-variant.entity";
import { VariantStockService } from "src/Variants/variant-stock.service";
import { ProductCombineDismissalEntity } from "src/Global/Entities/product-combine-dismissal.entity";
import { CombineProductsController } from "../combine-products/combine-products.controller";
import { CombineProductsService } from "../combine-products/combine-products.service";
import { NavGroupEntity } from "src/Global/Entities/nav-group.entity";
import { NavLabelEntity } from "src/Global/Entities/nav-label.entity";
import { NavMenuMigrationEntity } from "src/Global/Entities/nav-menu-migration.entity";
import { MenuController } from "../menu/menu.controller";
import { MenuService } from "../menu/menu.service";
import { MenuMigration } from "../menu/menu-migration";
import { AgeBadgeMigration } from "../age-badge/age-badge";
import { HeroSlideEntity } from "src/Global/Entities/hero-slide.entity";
import { HeroSlidesController } from "../hero-slides/hero-slides.controller";
import { HeroSlidesService } from "../hero-slides/hero-slides.service";
import { ReportsController } from "../reports/reports.controller";
import { ReportsService } from "../reports/reports.service";
import { SitemapController } from "../sitemap/sitemap.controller";
import { SitemapService } from "../sitemap/sitemap.service";
import { CustomerHistoryController } from "../customer-history/customer-history.controller";
import { PathaoHistoryEntity } from "src/Global/Entities/pathao-history.entity";
import { PathaoHistoryService } from "../customer-history/pathao-history.service";
// dotenv.config();

@Module({
    imports: [
        ConfigModule,
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.registerAsync({
            imports: [ConfigModule],
            useFactory: async (configService: ConfigService) => ({
                secret: configService.get<string>('JWT_SECRET'),
                signOptions: { expiresIn: '7d' },
            }),
            inject: [ConfigService],
        }),

        TypeOrmModule.forFeature([
            ActivityEntity,
            AdminEntity,
            BannerEntity,
            BlacklistToken,
            BuyingHistoryEntity,
            CategoryEntity,
            ColorSizeEntity,
            ColorEntity,
            CourierInfo,
            CartsEntity,
            CouponEntity,
            CustomizationRequestEntity,
            CustomImgElement,
            CustomTextElement,
            CustomerActivityEntity,
            DeliveryStatusEntity,
            EmployeeEntity,
            FabricEntity,
            GenderEntity,
            MessageEntity,
            // Site menu (docs/MENU.md)
            NavGroupEntity,
            NavLabelEntity,
            NavMenuMigrationEntity,
            NewArrivalEntity,
            HomeSectionEntity,
            // Home page photo slider
            HeroSlideEntity,
            OtpEntity,
            PaymentInfo,
            PaymentMethodEntity,
            PopUpEntity,
            ProductPictureEntity,
            ProductEntity,
            ProductSizeCategoryEntity,
            // Product variants, phase 1 (docs/PRODUCT_VARIANTS.md).
            ProductColorEntity,
            ProductVariantEntity,
            // "Combine products" (docs/COMBINE_PRODUCTS.md)
            ProductCombineDismissalEntity,
            PartnerEntity,
            PathaoHistoryEntity,
            ReturnEntity,
            RoleEntity,
            RolePermissionEntity,
            AuditLogEntity,
            SiteSettingEntity,
            SizeEntity,
            SubCategoryEntity,
            SubSubCategoryEntity,
            UserEntity,
            UnreadMessageEntity,
            ViewProductEntity,
            WishEntity,
        ])],
    controllers: [
        AdminController,
        RbacController,
        PopUpsController,
        DiscountController,
        SiteSettingsController,
        PaymentMethodsController,
        CombineProductsController,
        AttributesController,
        MenuController,
        HeroSlidesController,
        ReportsController,
        SitemapController,
        CustomerHistoryController,
    ],
    providers: [
        AdminService,
        ProductDiscountService,
        AttributesService,
        JwtStrategy,
        OrderAccessGuard,
        CartOwnerGuard,
        FirebaseAuthGuard,
        ConfigService,
        RbacService,
        // Global, deny-by-default route access check - see src/Rbac.
        { provide: APP_GUARD, useClass: AccessPolicyGuard },
        StaffService,
        AuditService,
        // Mirrors stock rows into product_variant (shadow copy, nothing reads it yet).
        VariantStockService,
        // Global: records every staff write (see src/Rbac/audit.interceptor).
        { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
        PopUpsService,
        SiteSettingsService,
        PaymentMethodsService,
        CombineProductsService,
        MenuService,
        MenuMigration,
        AgeBadgeMigration,
        HeroSlidesService,
        SitemapService,
        PathaoHistoryService,
        ReportsService,
    ],
})

export class AdminModule { }