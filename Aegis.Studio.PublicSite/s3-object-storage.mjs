import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

export class S3ObjectStorage {
  constructor({bucket, region, endpoint, forcePathStyle = false, timeoutMs}) {
    this.bucket = bucket;
    this.timeoutMs = timeoutMs;
    this.client = new S3Client({region, endpoint, forcePathStyle, maxAttempts:3});
  }
  options() {
    return this.timeoutMs ? {abortSignal:AbortSignal.timeout(this.timeoutMs)} : undefined;
  }
  async put(key, type, bytes) {
    await this.client.send(new PutObjectCommand({Bucket:this.bucket,Key:key,Body:bytes,
      ContentType:type,CacheControl:'private, no-store',ServerSideEncryption:'AES256'}),
    this.options());
  }
  get(key, range) {
    return this.client.send(new GetObjectCommand({Bucket:this.bucket,Key:key,Range:range}),
      this.options());
  }
  async delete(key) {
    await this.client.send(new DeleteObjectCommand({Bucket:this.bucket,Key:key}),
      this.options());
  }
}
