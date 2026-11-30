resource "google_firestore_database" "finance" {
  project                 = var.project_id
  name                    = "finance"
  location_id             = var.firestore_location
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"

  depends_on = [google_project_service.apis]
}

resource "google_firestore_index" "transactions_kind_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "transactions"

  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "transactions_month_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "transactions"

  fields {
    field_path = "month"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "DESCENDING"
  }
}

# ---- per-environment (household) queries -------------------------------------------------------------------------
# Every finance query is scoped with where("envId" == ...), so the old (kind,date) and (month,date) indexes above are
# no longer used by the current code. They are kept so a rollback to the previous revision keeps working; delete them
# once the environments release is settled.

# GET /api/transactions (all kinds), paginated newest first
resource "google_firestore_index" "transactions_env_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "transactions"

  fields {
    field_path = "envId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "DESCENDING"
  }
}

# GET /api/transactions?kind=spend|income|transfer
resource "google_firestore_index" "transactions_env_kind_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "transactions"

  fields {
    field_path = "envId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "DESCENDING"
  }
}

# GET /api/transactions.csv (month filter, newest first)
resource "google_firestore_index" "transactions_env_month_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "transactions"

  fields {
    field_path = "envId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "month"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "DESCENDING"
  }
}

# Net-worth series, goals and cash-flow history: snapshots in a date range, oldest first
resource "google_firestore_index" "snapshots_env_date" {
  project    = var.project_id
  database   = google_firestore_database.finance.name
  collection = "snapshots"

  fields {
    field_path = "envId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "date"
    order      = "ASCENDING"
  }
}

# Custom categories need no composite index: `categories` is read with where("envId" == ...) only, and the delete
# reassignment reads transactions with where("envId" == ...) + where("category" == ...) (equality filters only).
