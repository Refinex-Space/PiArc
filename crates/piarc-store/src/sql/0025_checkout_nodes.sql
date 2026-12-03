CREATE TABLE checkout_nodes (
    plan_id TEXT PRIMARY KEY REFERENCES workspace_preparations(id) ON DELETE CASCADE,
    checkout_id TEXT NOT NULL,
    files TEXT NOT NULL
);
CREATE INDEX nodes_by_checkout ON checkout_nodes(checkout_id);
