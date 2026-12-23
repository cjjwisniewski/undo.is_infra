resource "azurerm_storage_account" "static_site" {
  name                     = "${local.project_prefix}site"
  resource_group_name      = azurerm_resource_group.rg.name
  location                 = azurerm_resource_group.rg.location
  account_tier             = "Standard"
  account_replication_type = "LRS"

  # static_website is supported in BlobStorage or StorageV2
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false

  blob_properties {
    versioning_enabled = true

    delete_retention_policy {
      days = 30
    }

    container_delete_retention_policy {
      days = 30
    }
  }

  static_website {
    index_document     = "index.html"
    error_404_document = "404.html"
  }

  custom_domain {
    name          = "www.${local.domain_name}"
    use_subdomain = true
  }

  tags = local.tags

  # Ensure the asverify CNAME is created in Cloudflare before Azure attempts to validate the domain
  depends_on = [cloudflare_record.asverify]
}

resource "azurerm_storage_container" "tfstate" {
  name                  = "tfstate"
  storage_account_name  = azurerm_storage_account.static_site.name
  container_access_type = "private"
}
