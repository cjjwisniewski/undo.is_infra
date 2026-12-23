variable "resend_api_key" {
  description = "Resend API key for undois-contact-api email delivery to cameron@undo.is"
  type        = string
  sensitive   = true

  validation {
    condition     = length(trimspace(var.resend_api_key)) > 0
    error_message = "resend_api_key must be non-empty to prevent wiping the live undois-contact-api Worker secret."
  }
}

variable "discord_contact_webhook_url" {
  description = "Discord webhook URL for instant contact form notifications"
  type        = string
  sensitive   = true

  validation {
    condition     = length(trimspace(var.discord_contact_webhook_url)) > 0
    error_message = "discord_contact_webhook_url must be non-empty to prevent wiping the live undois-contact-api Worker secret."
  }
}
