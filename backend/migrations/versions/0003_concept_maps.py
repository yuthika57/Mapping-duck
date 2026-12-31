"""concept maps: maps, nodes, edges and their citations

Revision ID: 0003
Revises: 0002
Create Date: 2026-11-23
"""

import sqlalchemy as sa
from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def _fk(name: str, target: str, nullable: bool = False) -> sa.Column:
    return sa.Column(
        name, sa.Integer(), sa.ForeignKey(target, ondelete="CASCADE"), nullable=nullable
    )


def upgrade() -> None:
    op.create_table(
        "course_maps",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("course_id", "courses.id"),
        sa.Column("passages_hash", sa.String(64), nullable=False),
        sa.Column("passage_count", sa.Integer(), nullable=False),
        sa.Column("removed_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_course_maps_user_id", "course_maps", ["user_id"])
    op.create_index("ix_course_maps_course_id", "course_maps", ["course_id"])

    op.create_table(
        "map_nodes",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("map_id", "course_maps.id"),
        sa.Column("key", sa.String(20), nullable=False),
        sa.Column("label", sa.String(120), nullable=False),
        sa.Column("summary", sa.String(500), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("check_this", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_map_nodes_map_id", "map_nodes", ["map_id"])

    op.create_table(
        "map_edges",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("map_id", "course_maps.id"),
        _fk("source_id", "map_nodes.id"),
        _fk("target_id", "map_nodes.id"),
        sa.Column("relation", sa.String(60), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
    )
    op.create_index("ix_map_edges_map_id", "map_edges", ["map_id"])

    op.create_table(
        "map_citations",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("node_id", "map_nodes.id", nullable=True),
        _fk("edge_id", "map_edges.id", nullable=True),
        _fk("passage_id", "passages.id"),
        sa.Column("quote", sa.String(500), nullable=False),
    )
    op.create_index("ix_map_citations_node_id", "map_citations", ["node_id"])
    op.create_index("ix_map_citations_edge_id", "map_citations", ["edge_id"])
    op.create_index("ix_map_citations_passage_id", "map_citations", ["passage_id"])


def downgrade() -> None:
    op.drop_table("map_citations")
    op.drop_table("map_edges")
    op.drop_table("map_nodes")
    op.drop_table("course_maps")
