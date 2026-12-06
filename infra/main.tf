# Replacing this resource deletes every meal. Back up before changing name or location.
resource "cloudflare_d1_database" "meals" {
  account_id            = var.account_id
  name                  = "meal-logger"
  primary_location_hint = var.location
}
