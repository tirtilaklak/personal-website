declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    HPMA_SITE_SERVICE_TOKEN?: string;
    BUCKET?: R2Bucket;
  }
}
