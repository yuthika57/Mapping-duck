"""explanations and their compare flags

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-25
"""

import sqlalchemy as sa
from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def _fk(name: str, target: str, ondelete: str = "CASCADE", nullable: bool = False) -> sa.Column:
    return sa.Column(
        name, sa.Integer(), sa.ForeignKey(target, ondelete=ondelete), nullable=nullable
    )


def upgrade() -> None:
    op.create_table(
        "explanations",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("course_id", "courses.id"),
        _fk("map_id", "course_maps.id"),
        sa.Column("topic", sa.JSON(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("unjudged", sa.JSON(), nullable=False),
        sa.Column("changed_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_explanations_user_id", "explanations", ["user_id"])
    op.create_index("ix_explanations_course_id", "explanations", ["course_id"])
    op.create_index("ix_explanations_map_id", "explanations", ["map_id"])

    op.create_table(
        "flags",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("explanation_id", "explanations.id"),
        _fk("node_id", "map_nodes.id"),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("reason", sa.String(400), nullable=False),
        _fk("passage_id", "passages.id", ondelete="SET NULL", nullable=True),
        sa.Column("quote", sa.String(500), nullable=True),
        sa.Column("student_quote", sa.String(500), nullable=True),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("disputed_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_flags_explanation_id", "flags", ["explanation_id"])
    op.create_index("ix_flags_node_id", "flags", ["node_id"])
    op.create_index("ix_flags_passage_id", "flags", ["passage_id"])


def downgrade() -> None:
    op.drop_table("flags")
    op.drop_table("explanations")
