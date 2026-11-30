import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class AdminLogsQueryDto {
  @IsOptional() @IsIn(['full', 'recent']) view: 'full' | 'recent' = 'full';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 15;
  @IsOptional() @IsString() @MaxLength(100) search = '';
  @IsOptional() @IsIn(['All', 'Active', 'Completed']) status: 'All' | 'Active' | 'Completed' = 'All';
}
