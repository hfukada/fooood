variable "account_id" {
  description = "Cloudflare account id (dashboard sidebar, or `npx wrangler whoami`)."
  type        = string
}

variable "location" {
  description = "Location hint for D1: wnam, enam, weur, eeur, apac, oc."
  type        = string
  default     = "apac"
}
