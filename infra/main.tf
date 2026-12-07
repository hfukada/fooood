# Replacing this resource deletes every meal. Back up before changing name or location.
# The real database is named "fooood" (wrangler.jsonc's database_name is only a local label).
resource "cloudflare_d1_database" "meals" {
  account_id            = var.account_id
  name                  = "fooood"
  primary_location_hint = var.location

  lifecycle {
    # Created without a location hint; changing it would force a replacement.
    ignore_changes = [primary_location_hint]
    # Any plan that would delete the database fails instead.
    prevent_destroy = true
  }
}

# OAuth clients, grants and tokens for the MCP server. Losing it only signs connected agents out.
resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.account_id
  title      = "meal-logger-oauth"
}
