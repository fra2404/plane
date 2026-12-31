# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.db import migrations, models
from django.db.models import Q


def migrate_unpaid_data(apps, schema_editor):
    WorkspaceMember = apps.get_model("db", "WorkspaceMember")
    Project = apps.get_model("db", "Project")
    WorklogPayment = apps.get_model("db", "WorklogPayment")

    # Existing zero-amount records were used to mark hours as settled without
    # compensation; reclassify them as explicit unpaid settlements while keeping
    # their duration, date and notes untouched.
    WorklogPayment.objects.filter(Q(amount=0) | Q(amount__isnull=True)).update(kind="unpaid")

    # Partners / non-compensated members.
    WorkspaceMember.objects.filter(
        member__email__in=[
            "tommasogioia.s@gmail.com",
            "francesco.albano@mindhouse.it",
        ]
    ).update(is_unpaid=True)

    # Internal projects whose hours are not payable for any member.
    Project.objects.filter(
        workspace__slug="algios",
        name__in=["Algios", "Management", "Verbatim"],
    ).update(is_unpaid=True)


class Migration(migrations.Migration):
    dependencies = [
        ("db", "0138_project_contract_value_expenses"),
    ]

    operations = [
        migrations.AddField(
            model_name="workspacemember",
            name="is_unpaid",
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name="project",
            name="is_unpaid",
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name="worklogpayment",
            name="kind",
            field=models.CharField(
                choices=[("payment", "Payment"), ("unpaid", "Unpaid")],
                default="payment",
                max_length=20,
            ),
        ),
        migrations.RunPython(migrate_unpaid_data, migrations.RunPython.noop),
    ]
