export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "auth_not_configured"
  | "invalid_request"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "invalid_url"
  | "unsupported_platform"
  | "upload_incomplete"
  | "not_configured"
  | "plan_limit"
  | "rate_limited"
  | "internal_error";

export interface ApiErrorBody {
  error: { code: ApiErrorCode; message: string };
}

export interface CurrentUser {
  id: string;
  email: string;
}
