"""fix quizzes: quizzes on a map node, their questions, and graded attempts

Revision ID: 0005
Revises: 0004
Create Date: 2026-11-25
"""

import sqlalchemy as sa
from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def _fk(name: str, target: str, nullable: bool = False, ondelete: str = "CASCADE") -> sa.Column:
    return sa.Column(
        name, sa.Integer(), sa.ForeignKey(target, ondelete=ondelete), nullable=nullable
    )


def upgrade() -> None:
    op.create_table(
        "fix_quizzes",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("map_id", "course_maps.id"),
        _fk("node_id", "map_nodes.id"),
        sa.Column("removed_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_fix_quizzes_user_id", "fix_quizzes", ["user_id"])
    op.create_index("ix_fix_quizzes_map_id", "fix_quizzes", ["map_id"])
    op.create_index("ix_fix_quizzes_node_id", "fix_quizzes", ["node_id"])

    op.create_table(
        "fix_quiz_questions",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("quiz_id", "fix_quizzes.id"),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("node_key", sa.String(20), nullable=False),
        sa.Column("question", sa.String(300), nullable=False),
        sa.Column("choices", sa.JSON(), nullable=False),
        sa.Column("answer_index", sa.Integer(), nullable=False),
        sa.Column("explanation", sa.String(400), nullable=False),
        _fk("passage_id", "passages.id", nullable=True, ondelete="SET NULL"),
        sa.Column("quote", sa.String(500), nullable=False),
    )
    op.create_index("ix_fix_quiz_questions_quiz_id", "fix_quiz_questions", ["quiz_id"])
    op.create_index("ix_fix_quiz_questions_passage_id", "fix_quiz_questions", ["passage_id"])

    op.create_table(
        "quiz_attempts",
        sa.Column("id", sa.Integer(), primary_key=True),
        _fk("user_id", "users.id"),
        _fk("quiz_id", "fix_quizzes.id"),
        sa.Column("answers", sa.JSON(), nullable=False),
        sa.Column("score", sa.Integer(), nullable=False),
        sa.Column("total", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_quiz_attempts_user_id", "quiz_attempts", ["user_id"])
    op.create_index("ix_quiz_attempts_quiz_id", "quiz_attempts", ["quiz_id"])


def downgrade() -> None:
    op.drop_table("quiz_attempts")
    op.drop_table("fix_quiz_questions")
    op.drop_table("fix_quizzes")
