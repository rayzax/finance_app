variable "project_id" {
  description = "GCP project ID that hosts Reserve."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Artifact Registry and Cloud Scheduler."
  type        = string
  default     = "us-central1"
}

variable "firestore_location" {
  description = "Location of the Firestore database (multi-region such as nam5, or a region)."
  type        = string
  default     = "nam5"
}

variable "plaid_production_secret_enabled" {
  description = "Mount the optional plaid-production-secret into Cloud Run as PLAID_PRODUCTION_SECRET. The deploy workflow sets this to true only once that secret has a version (Cloud Run cannot start a revision that references a secret with none). While false, production environments show \"bank linking isn't available yet\"."
  type        = bool
  default     = false
}

variable "app_domain" {
  description = "Optional custom domain (for example reserve.example.com). Empty disables the domain mapping."
  type        = string
  default     = ""
}

variable "app_timezone" {
  description = "IANA timezone used for all date calculations and the sync schedule."
  type        = string
  default     = "America/Denver"
}
