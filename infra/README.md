# Infrastructure (Terraform)

Terraform owns the long-lived Cloudflare resources; the D1 database and the KV namespace that holds the MCP server's OAuth state. Wrangler (in `meal-logger/`) owns code deploys, D1 migrations and Worker secrets.

| Terraform (`main.tf`) | Wrangler | Manual, once |
|---|---|---|
| D1 database `fooood` | `npm run deploy` | Terraform install |
| KV namespace `meal-logger-oauth` | | |
| | `npm run db:migrate` | Cloudflare API token |
| | `npm run deploy:all` | workers.dev subdomain |
| | | Google OAuth client |

Everything here is on Cloudflare's free plan with no payment method.

## One-time setup

1. **Terraform** 1.10 or newer: `terraform -version`.
2. **Cloudflare API token** (for the provider): dashboard → My Profile → API Tokens → Create custom token. Account permissions: **D1: Edit** and **Workers KV Storage: Edit**.
3. **Workers subdomain:** dashboard → Workers & Pages → set your `<sub>.workers.dev` subdomain if you haven't.

## Run

```sh
cd infra
cp terraform.tfvars.example terraform.tfvars  # fill in account_id
export CLOUDFLARE_API_TOKEN=...

terraform init
terraform plan
terraform apply
terraform output d1_database_id
terraform output oauth_kv_id
```

Then set `database_id` and the `OAUTH_KV` `id` in `meal-logger/wrangler.jsonc` to those values.

## Notes

- **State** is `infra/terraform.tfstate` (gitignored). It holds no secrets, only resource ids. Back it up; if it's lost, `terraform import cloudflare_d1_database.meals '<account_id>/<database_id>'` recovers it.
- **The KV namespace holds only OAuth clients and tokens.** Replacing it signs every connected agent out; nothing else is lost.
- **Replacing D1 deletes data.** If a plan shows `must be replaced` on the database, stop and back up first (`npx wrangler d1 export meal-logger --remote --output backup.sql`).
