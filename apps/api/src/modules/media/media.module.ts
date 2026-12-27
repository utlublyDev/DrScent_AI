import { Module } from '@nestjs/common';
import { MediaService } from './media.service';

/** Voice + image understanding and voice replies (whisper.cpp, macOS say, ffmpeg). */
@Module({
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}
