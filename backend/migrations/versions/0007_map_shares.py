"""map shares: read-only maps for the viewer role

Revision ID: 0007
Revises: 0006
Create Date: 2026-11-30
"""

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "map_shares",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("map_id", sa.Integer(),
                  sa.ForeignKey("course_maps.id", ondelete="CASCADE"), nullable=False),
        sa.Column("owner_id", sa.Integer(),
                  sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("viewer_email", sa.String(255), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("map_id", "viewer_email", name="uq_map_shares_map_email"),
    )
    op.create_index("ix_map_shares_map_id", "map_shares", ["map_id"])
    op.create_index("ix_map_shares_owner_id", "map_shares", ["owner_id"])
    op.create_index("ix_map_shares_viewer_email", "map_shares", ["viewer_email"])


def downgrade() -> None:
    op.drop_index("ix_map_shares_viewer_email", table_name="map_shares")
    op.drop_index("ix_map_shares_owner_id", table_name="map_shares")
    op.drop_index("ix_map_shares_map_id", table_name="map_shares")
    op.drop_table("map_shares")
