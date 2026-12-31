# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import re

from rest_framework import serializers

from plane.app.serializers.base import BaseSerializer
from plane.app.serializers.user import UserLiteSerializer
from plane.db.models import IssueWorklog, WorklogPayment
from plane.utils.worklog import validate_worklog_duration


class IssueWorklogSerializer(BaseSerializer):
    actor_detail = UserLiteSerializer(read_only=True, source="actor")

    class Meta:
        model = IssueWorklog
        fields = [
            "id",
            "issue",
            "project",
            "workspace",
            "actor",
            "actor_detail",
            "duration",
            "description",
            "logged_at",
            "created_at",
            "updated_at",
            "created_by",
            "updated_by",
        ]
        read_only_fields = [
            "id",
            "issue",
            "project",
            "workspace",
            "actor",
            "created_at",
            "updated_at",
            "created_by",
            "updated_by",
        ]

    def validate_description(self, value):
        if value is None:
            return ""
        if not isinstance(value, str):
            raise serializers.ValidationError("Description must be a string.")
        if len(value) > 2000:
            raise serializers.ValidationError("Description is too long.")
        return value

    def validate_duration(self, value):
        try:
            return validate_worklog_duration(value)
        except ValueError as exc:
            raise serializers.ValidationError(str(exc)) from exc


class WorklogPaymentSerializer(BaseSerializer):
    actor_detail = UserLiteSerializer(read_only=True, source="actor")

    class Meta:
        model = WorklogPayment
        fields = [
            "id",
            "workspace",
            "project",
            "actor",
            "actor_detail",
            "month",
            "kind",
            "duration",
            "amount",
            "paid_at",
            "note",
            "created_at",
            "updated_at",
            "created_by",
            "updated_by",
        ]
        read_only_fields = ["id", "workspace", "created_at", "updated_at", "created_by", "updated_by"]

    def validate_month(self, value):
        value = (value or "").strip()
        if not re.match(r"^\d{4}-\d{2}$", value):
            raise serializers.ValidationError("Month must be in YYYY-MM format.")
        return value

    def validate_kind(self, value):
        valid = {choice[0] for choice in WorklogPayment.KIND_CHOICES}
        if value not in valid:
            raise serializers.ValidationError("Kind must be 'payment' or 'unpaid'.")
        return value

    def validate_duration(self, value):
        if value is None:
            return 0
        try:
            value = int(value)
        except (TypeError, ValueError) as exc:
            raise serializers.ValidationError("Duration must be an integer (seconds).") from exc
        if value < 0:
            raise serializers.ValidationError("Duration cannot be negative.")
        return value

    def validate_note(self, value):
        return value or ""
