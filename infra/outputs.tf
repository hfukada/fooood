output "d1_database_id" {
  description = "Copy into meal-logger/wrangler.jsonc: d1_databases[0].database_id"
  value       = cloudflare_d1_database.meals.id
}

output "oauth_kv_id" {
  description = "Copy into meal-logger/wrangler.jsonc: kv_namespaces[0].id"
  value       = cloudflare_workers_kv_namespace.oauth.id
}
