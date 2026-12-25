terraform {
  required_version = ">= 1.9.0, < 2.0.0"

  backend "azurerm" {
    resource_group_name  = "undoissite"
    storage_account_name = "undoissite"
    container_name       = "tfstate"
    key                  = "terraform.tfstate"
  }

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 4.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 2.0"
    }
  }
}

provider "azurerm" {
  features {}
}

provider "azuread" {}

provider "cloudflare" {
  # Requires CLOUDFLARE_API_TOKEN environment variable to be set
}
