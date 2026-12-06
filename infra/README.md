# Infrastructure (Terraform)

Terraform owns the long-lived Cloudflare resources; today that's only the D1 database. Wrangler (in `meal-logger/`) owns code deploys, D1 migrations and Worker secrets.

| Terraform (`main.tf`) | Wrangler | Manual, once |
|---|---|---|
| D1 database `meal-logger` | `npm run deploy` | Terraform install |
| | `npm run db:migrate` | Cloudflare API token |
| | `npm run secrets:push` | workers.dev subdomain |
| | | Google OAuth client |

Everything here is on Cloudflare's free plan with no payment method.

## One-time setup

1. **Terraform** 1.10 or newer: `terraform -version`.
2. **Cloudflare API token** (for the provider): dashboard → My Profile → API Tokens → Create custom token. Account permission: **D1: Edit**.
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
```

Then set `database_id` in `meal-logger/wrangler.jsonc` to that value.

## Notes

- **State** is `infra/terraform.tfstate` (gitignored). It holds no secrets, only resource ids. Back it up; if it's lost, `terraform import cloudflare_d1_database.meals '<account_id>/<database_id>'` recovers it.
- **Replacing D1 deletes data.** If a plan shows `must be replaced` on the database, stop and back up first (`npx wrangler d1 export meal-logger --remote --output backup.sql`).
