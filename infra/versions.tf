terraform {
  required_version = ">= 1.10"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.30"
    }
  }

  # State is a local file (terraform.tfstate, gitignored). Back it up.
  # To move it somewhere remote later: add a backend block and run `terraform init -migrate-state`.
}

# Reads CLOUDFLARE_API_TOKEN from the environment.
provider "cloudflare" {}
