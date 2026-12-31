"""explanations: the duck's follow-up question and the student's answer

Revision ID: 0008
Revises: 0007
Create Date: 2026-11-30
"""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "explanations", sa.Column("follow_up_question", sa.String(300), nullable=True)
    )
    op.add_column("explanations", sa.Column("follow_up_answer", sa.Text(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("explanations") as batch:
        batch.drop_column("follow_up_answer")
        batch.drop_column("follow_up_question")
