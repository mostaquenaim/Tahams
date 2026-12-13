import { Controller, Get } from '@nestjs/common';
import { Public } from 'src/Rbac/access.decorators';
import { SitemapService } from './sitemap.service';

@Controller('admin/sitemap')
export class SitemapController {
  constructor(private readonly sitemap: SitemapService) {}

  // Public: these product pages are public already; the list holds only
  // their addresses (slugs), nothing else.
  @Public()
  @Get('products')
  async products() {
    return { products: await this.sitemap.productSlugs() };
  }
}
