"""map_sources: the files each map was built from

Maps built before this have no rows and keep using every file in the course.

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-03
"""

import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "map_sources",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "map_id",
            sa.Integer(),
            sa.ForeignKey("course_maps.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "document_id",
            sa.Integer(),
            sa.ForeignKey("documents.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("filename", sa.String(255), nullable=False),
    )
    op.create_index("ix_map_sources_map_id", "map_sources", ["map_id"])
    op.create_index("ix_map_sources_document_id", "map_sources", ["document_id"])


def downgrade() -> None:
    op.drop_index("ix_map_sources_document_id", table_name="map_sources")
    op.drop_index("ix_map_sources_map_id", table_name="map_sources")
    op.drop_table("map_sources")
