import { ValidationPipe } from '@nestjs/common';

// Strict DTO validation for a single @Body()/@Query(): unknown fields are an
// error, not silently ignored (so `{"role":"admin"}`-style extras can't sneak
// through), and the payload is turned into the DTO class so its
// class-transformer rules (@Transform, @Type) run. There is no implicit type
// conversion: "12" is not accepted where the DTO says number.
export const StrictValidation = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
