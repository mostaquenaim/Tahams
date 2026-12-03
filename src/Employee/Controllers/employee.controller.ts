import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  Res
} from '@nestjs/common';
import { EmployeeService } from '../Services/employee.service';
import { ImageUpload, UPLOAD_RESPONSE_CSP } from 'src/Global/uploads/image-upload';
import { EmployeeForm } from '../DTOs/employeeform.dto';
import { Public } from 'src/Rbac/access.decorators';



@Controller('employee')
export class EmployeeController {
  constructor(private readonly appService: EmployeeService) { }

  @Public()
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Public()
  @Post('create')
  createUser(@Body() createUser: EmployeeForm) {
    return this.appService.createUser(createUser);
  }


  @Public()
  @Get('name')
  getName(): string {
    return this.appService.getName();
  }

  @Public()
  @Get(':id')
  findOne(@Param('id') xd: string): string {
    return `This action returns a #${xd} cat`;
  }

  @Public()
  @Post('upload')
  @ImageUpload('file', { required: true, maxBytes: 30000 })
  uploadFile(@UploadedFile() file: Express.Multer.File) {
    return file.filename;
  }

  @Public()
  @Get('/getimage/:name')
  getImages(@Param('name') name, @Res() res) {
    res.setHeader('Content-Security-Policy', UPLOAD_RESPONSE_CSP);
    res.sendFile(name, { root: './uploads' })
  }





}
