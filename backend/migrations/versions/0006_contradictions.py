"""contradiction checks: notes vs slides disagreements and the student's choice

Revision ID: 0006
Revises: 0005
Create Date: 2026-11-26
"""

import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def _fk(name: str, target: str, nullable: bool = False, ondelete: str = "CASCADE") -> sa.Column:
    return sa.Column(
        name, sa.Integer(), sa.ForeignKey(target, ondelete=ondelete), nullable=nullable
    )


def upgrade() -> None:
    op.create_table(
        "contradiction_checks",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("course_id", "courses.id"),
        sa.Column("passages_hash", sa.String(64), nullable=False),
        sa.Column("notes_count", sa.Integer(), nullable=False),
        sa.Column("materials_count", sa.Integer(), nullable=False),
        sa.Column("removed_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_contradiction_checks_user_id", "contradiction_checks", ["user_id"])
    op.create_index("ix_contradiction_checks_course_id", "contradiction_checks", ["course_id"])

    op.create_table(
        "contradictions",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("check_id", "contradiction_checks.id"),
        sa.Column("topic", sa.String(120), nullable=False),
        sa.Column("notes_claim", sa.String(300), nullable=False),
        _fk("notes_passage_id", "passages.id", nullable=True, ondelete="SET NULL"),
        sa.Column("notes_quote", sa.String(500), nullable=False),
        sa.Column("materials_claim", sa.String(300), nullable=False),
        _fk("materials_passage_id", "passages.id", nullable=True, ondelete="SET NULL"),
        sa.Column("materials_quote", sa.String(500), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("resolution", sa.String(20), nullable=True),
        sa.Column("resolved_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_contradictions_user_id", "contradictions", ["user_id"])
    op.create_index("ix_contradictions_check_id", "contradictions", ["check_id"])


def downgrade() -> None:
    op.drop_table("contradictions")
    op.drop_table("contradiction_checks")
