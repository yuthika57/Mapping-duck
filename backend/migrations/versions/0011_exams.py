"""Saved short-answer exams, attempts and recoverable request receipts.

Revision ID: 0011
Revises: 0010
Create Date: 2026-12-04
"""

import sqlalchemy as sa
from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def _id():
    return sa.Column("id", sa.Integer(), primary_key=True)


def _fk(name, target, nullable=False, ondelete="CASCADE"):
    return sa.Column(name, sa.Integer(), sa.ForeignKey(target, ondelete=ondelete), nullable=nullable)


def _created():
    return sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False)


def upgrade() -> None:
    op.create_table(
        "exams", _id(), _fk("user_id", "users.id"), _fk("course_id", "courses.id"),
        _fk("map_id", "course_maps.id"), _created(),
        sa.Column("version", sa.String(30), nullable=False),
        sa.Column("inventory", sa.JSON(), nullable=False),
        sa.Column("evidence", sa.JSON(), nullable=False),
    )
    op.create_table(
        "exam_questions", _id(), _fk("exam_id", "exams.id"),
        sa.Column("key", sa.String(20), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("criteria", sa.JSON(), nullable=False),
        sa.UniqueConstraint("exam_id", "key", name="uq_exam_question_key"),
        sa.UniqueConstraint("exam_id", "position", name="uq_exam_question_position"),
    )
    op.create_table(
        "exam_citations", _id(), _fk("question_id", "exam_questions.id"),
        sa.Column("criterion_key", sa.String(30), nullable=False),
        _fk("passage_id", "passages.id", nullable=True, ondelete="SET NULL"),
        sa.Column("quote", sa.String(500), nullable=False),
        sa.UniqueConstraint("question_id", "criterion_key", name="uq_exam_citation_criterion"),
    )
    op.create_table(
        "exam_attempts", _id(), _fk("user_id", "users.id"), _fk("exam_id", "exams.id"),
        _created(), sa.Column("completed_at", sa.DateTime(), nullable=True),
        sa.Column("state", sa.String(20), nullable=False),
        sa.Column("answers", sa.JSON(), nullable=False),
        sa.Column("results", sa.JSON(), nullable=True),
        sa.Column("grading_complete", sa.Boolean(), nullable=False),
        sa.Column("version", sa.String(30), nullable=False),
    )
    op.create_table(
        "exam_requests", _id(), _fk("user_id", "users.id"), _fk("course_id", "courses.id"),
        sa.Column("request_id", sa.String(36), nullable=False),
        sa.Column("operation", sa.String(10), nullable=False),
        sa.Column("map_id", sa.Integer(), nullable=False),
        sa.Column("exam_id", sa.Integer(), nullable=True),
        sa.Column("attempt_id", sa.Integer(), nullable=True),
        sa.Column("digest", sa.String(64), nullable=True),
        sa.Column("state", sa.String(20), nullable=False),
        sa.Column("lease_token", sa.String(36), nullable=True),
        sa.Column("lease_until", sa.DateTime(), nullable=True),
        sa.Column("error", sa.String(400), nullable=True), _created(),
        sa.UniqueConstraint("user_id", "request_id", name="uq_exam_request_owner_key"),
    )
    for table, columns in {
        "exams": ("user_id", "course_id", "map_id"),
        "exam_questions": ("exam_id",),
        "exam_citations": ("question_id", "passage_id"),
        "exam_attempts": ("user_id", "exam_id"),
        "exam_requests": ("user_id", "course_id", "map_id"),
    }.items():
        for column in columns:
            op.create_index(f"ix_{table}_{column}", table, [column])


def downgrade() -> None:
    for table in ("exam_requests", "exam_attempts", "exam_citations", "exam_questions", "exams"):
        op.drop_table(table)
