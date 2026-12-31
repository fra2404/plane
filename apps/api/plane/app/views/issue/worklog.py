# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json
from decimal import Decimal

from django.core.serializers.json import DjangoJSONEncoder
from django.db.models import Count, Exists, Sum
from django.db.models.functions import TruncMonth
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework import status
from rest_framework.response import Response

from plane.app.permissions import ROLE, WorkspaceEntityPermission, allow_permission
from plane.app.serializers import IssueWorklogSerializer, WorklogPaymentSerializer
from plane.app.serializers.user import UserLiteSerializer
from plane.app.views.base import BaseAPIView
from plane.bgtasks.issue_activities_task import issue_activity
from plane.db.models import (
    Issue,
    IssueWorklog,
    Project,
    ProjectMember,
    User,
    Workspace,
    WorkspaceMember,
    WorklogPayment,
)
from plane.utils.host import base_host

from .. import BaseViewSet


def _time_tracking_disabled_response():
    return Response(
        {"error": "Time tracking is disabled for this project."},
        status=status.HTTP_400_BAD_REQUEST,
    )


def _get_scoped_issue(slug, project_id, issue_id):
    return Issue.objects.filter(
        pk=issue_id,
        project_id=project_id,
        workspace__slug=slug,
        project__archived_at__isnull=True,
    ).first()


def _guest_blocked_from_issue(request, slug, project_id, issue):
    return (
        ProjectMember.objects.filter(
            workspace__slug=slug,
            project_id=project_id,
            member=request.user,
            role=ROLE.GUEST.value,
            is_active=True,
        ).exists()
        and not issue.project.guest_view_all_features
        and issue.created_by_id != request.user.id
    )


class IssueWorklogViewSet(BaseViewSet):
    serializer_class = IssueWorklogSerializer
    model = IssueWorklog

    def get_queryset(self):
        return (
            super()
            .get_queryset()
            .filter(workspace__slug=self.kwargs.get("slug"))
            .filter(project_id=self.kwargs.get("project_id"))
            .filter(issue_id=self.kwargs.get("issue_id"))
            .filter(
                project__project_projectmember__member=self.request.user,
                project__project_projectmember__is_active=True,
                project__archived_at__isnull=True,
            )
            .select_related("actor", "issue", "project", "workspace")
            .annotate(
                is_member=Exists(
                    ProjectMember.objects.filter(
                        workspace__slug=self.kwargs.get("slug"),
                        project_id=self.kwargs.get("project_id"),
                        member_id=self.request.user.id,
                        is_active=True,
                    )
                )
            )
            .order_by("-logged_at", "-created_at")
            .distinct()
        )

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def retrieve(self, request, slug, project_id, issue_id, pk):
        issue = _get_scoped_issue(slug, project_id, issue_id)
        if not issue:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        if _guest_blocked_from_issue(request, slug, project_id, issue):
            return Response(
                {"error": "You are not allowed to view this issue"},
                status=status.HTTP_403_FORBIDDEN,
            )
        worklog = self.get_queryset().filter(pk=pk).first()
        if not worklog:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        return Response(IssueWorklogSerializer(worklog).data, status=status.HTTP_200_OK)

    def _total_logged_time(self, issue_id):
        total = IssueWorklog.objects.filter(
            workspace__slug=self.kwargs.get("slug"),
            project_id=self.kwargs.get("project_id"),
            issue_id=issue_id,
        ).aggregate(total=Sum("duration"))["total"]
        return total or 0

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def list(self, request, slug, project_id, issue_id):
        issue = _get_scoped_issue(slug, project_id, issue_id)
        if not issue:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        if _guest_blocked_from_issue(request, slug, project_id, issue):
            return Response(
                {"error": "You are not allowed to view this issue"},
                status=status.HTTP_403_FORBIDDEN,
            )
        return self.paginate(
            request=request,
            queryset=self.get_queryset(),
            order_by=request.GET.get("order_by", "-logged_at"),
            on_results=lambda worklogs: IssueWorklogSerializer(worklogs, many=True).data,
            extra_stats={"total_logged_time": self._total_logged_time(issue_id)},
            default_per_page=100,
            max_per_page=100,
        )

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def create(self, request, slug, project_id, issue_id):
        issue = _get_scoped_issue(slug, project_id, issue_id)
        if not issue:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        project = Project.objects.get(pk=project_id, workspace__slug=slug)
        if not project.is_time_tracking_enabled:
            return _time_tracking_disabled_response()
        if _guest_blocked_from_issue(request, slug, project_id, issue):
            return Response(
                {"error": "You are not allowed to log time on this issue"},
                status=status.HTTP_403_FORBIDDEN,
            )

        serializer = IssueWorklogSerializer(data=request.data)
        if serializer.is_valid():
            serializer.save(
                project_id=project_id,
                issue_id=issue_id,
                actor=request.user,
                created_by=request.user,
            )
            issue_activity.delay(
                type="worklog.activity.created",
                requested_data=json.dumps(
                    {
                        "id": str(serializer.data["id"]),
                        "duration": serializer.data["duration"],
                    },
                    cls=DjangoJSONEncoder,
                ),
                actor_id=str(request.user.id),
                issue_id=str(issue_id),
                project_id=str(project_id),
                current_instance=None,
                epoch=int(timezone.now().timestamp()),
                notification=False,
                origin=base_host(request=request, is_app=True),
            )
            return Response(serializer.data, status=status.HTTP_201_CREATED)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    @allow_permission(allowed_roles=[ROLE.ADMIN], creator=True, model=IssueWorklog)
    def partial_update(self, request, slug, project_id, issue_id, pk):
        issue = _get_scoped_issue(slug, project_id, issue_id)
        if not issue:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        project = Project.objects.get(pk=project_id, workspace__slug=slug)
        if not project.is_time_tracking_enabled:
            return _time_tracking_disabled_response()

        worklog = IssueWorklog.objects.filter(
            workspace__slug=slug,
            project_id=project_id,
            issue_id=issue_id,
            pk=pk,
        ).first()
        if not worklog:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )

        current_instance = json.dumps(IssueWorklogSerializer(worklog).data, cls=DjangoJSONEncoder)
        serializer = IssueWorklogSerializer(worklog, data=request.data, partial=True)
        if serializer.is_valid():
            serializer.save()
            issue_activity.delay(
                type="worklog.activity.updated",
                requested_data=json.dumps(
                    {
                        "id": str(pk),
                        "duration": serializer.data["duration"],
                    },
                    cls=DjangoJSONEncoder,
                ),
                actor_id=str(request.user.id),
                issue_id=str(issue_id),
                project_id=str(project_id),
                current_instance=current_instance,
                epoch=int(timezone.now().timestamp()),
                notification=False,
                origin=base_host(request=request, is_app=True),
            )
            return Response(serializer.data, status=status.HTTP_200_OK)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    @allow_permission(allowed_roles=[ROLE.ADMIN], creator=True, model=IssueWorklog)
    def destroy(self, request, slug, project_id, issue_id, pk):
        issue = _get_scoped_issue(slug, project_id, issue_id)
        if not issue:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        worklog = IssueWorklog.objects.filter(
            workspace__slug=slug,
            project_id=project_id,
            issue_id=issue_id,
            pk=pk,
        ).first()
        if not worklog:
            return Response(
                {"error": "The required object does not exist."},
                status=status.HTTP_404_NOT_FOUND,
            )
        current_instance = json.dumps(
            {"id": str(pk), "duration": worklog.duration},
            cls=DjangoJSONEncoder,
        )
        worklog.delete()
        issue_activity.delay(
            type="worklog.activity.deleted",
            requested_data=json.dumps({"worklog_id": str(pk)}),
            actor_id=str(request.user.id),
            issue_id=str(issue_id),
            project_id=str(project_id),
            current_instance=current_instance,
            epoch=int(timezone.now().timestamp()),
            notification=False,
            origin=base_host(request=request, is_app=True),
        )
        return Response(status=status.HTTP_204_NO_CONTENT)


class WorkspaceWorklogLogEndpoint(BaseAPIView):
    """Admin-only flat log of every worklog entry in the workspace (filterable + sortable)."""

    permission_classes = [WorkspaceEntityPermission]

    ORDER_BY_WHITELIST = {
        "logged_at",
        "-logged_at",
        "duration",
        "-duration",
        "actor__display_name",
        "-actor__display_name",
        "project__name",
        "-project__name",
        "issue__name",
        "-issue__name",
    }

    def get(self, request, slug):
        is_admin = WorkspaceMember.objects.filter(
            workspace__slug=slug,
            member=request.user,
            role=ROLE.ADMIN.value,
            is_active=True,
        ).exists()
        if not is_admin:
            return Response(
                {"error": "You don't have the required permissions."},
                status=status.HTTP_403_FORBIDDEN,
            )

        worklogs = IssueWorklog.objects.filter(
            workspace__slug=slug,
            project__archived_at__isnull=True,
        ).select_related("actor", "actor__avatar_asset", "project", "issue")

        project_id = request.GET.get("project_id")
        if project_id:
            worklogs = worklogs.filter(project_id=project_id)

        actor_id = request.GET.get("actor_id")
        if actor_id:
            worklogs = worklogs.filter(actor_id=actor_id)
        actor_ids = request.GET.get("actor_ids")
        if actor_ids:
            parsed_actor_ids = [value.strip() for value in actor_ids.split(",") if value.strip()]
            if parsed_actor_ids:
                worklogs = worklogs.filter(actor_id__in=parsed_actor_ids)

        date_from = parse_date(request.GET.get("date_from", "")) if request.GET.get("date_from") else None
        date_to = parse_date(request.GET.get("date_to", "")) if request.GET.get("date_to") else None
        if date_from:
            worklogs = worklogs.filter(logged_at__date__gte=date_from)
        if date_to:
            worklogs = worklogs.filter(logged_at__date__lte=date_to)

        order_by = request.GET.get("order_by", "-logged_at")
        if order_by not in self.ORDER_BY_WHITELIST:
            order_by = "-logged_at"
        worklogs = worklogs.order_by(order_by, "-created_at")

        try:
            limit = int(request.GET.get("limit", 500))
        except (TypeError, ValueError):
            limit = 500
        limit = max(1, min(limit, 2000))

        total_duration = worklogs.aggregate(total=Sum("duration"))["total"] or 0

        results = [
            {
                "id": str(worklog.id),
                "logged_at": worklog.logged_at.isoformat(),
                "actor_id": str(worklog.actor_id) if worklog.actor_id else None,
                "actor_detail": UserLiteSerializer(worklog.actor).data if worklog.actor else None,
                "project_id": str(worklog.project_id),
                "project_name": worklog.project.name if worklog.project else "",
                "issue_id": str(worklog.issue_id),
                "issue_name": worklog.issue.name if worklog.issue else "",
                "issue_sequence_id": worklog.issue.sequence_id if worklog.issue else None,
                "duration": worklog.duration or 0,
                "description": worklog.description or "",
            }
            for worklog in worklogs[:limit]
        ]

        return Response(
            {
                "results": results,
                "total": worklogs.count(),
                "total_duration": total_duration,
            },
            status=status.HTTP_200_OK,
        )


class WorkspaceWorklogSummaryEndpoint(BaseAPIView):
    """Workspace-level worklog recap for admins: hours per user per work item."""

    permission_classes = [WorkspaceEntityPermission]

    def get(self, request, slug):
        is_admin = WorkspaceMember.objects.filter(
            workspace__slug=slug,
            member=request.user,
            role=ROLE.ADMIN.value,
            is_active=True,
        ).exists()
        if not is_admin:
            return Response(
                {"error": "You don't have the required permissions."},
                status=status.HTTP_403_FORBIDDEN,
            )

        worklogs = (
            IssueWorklog.objects.filter(
                workspace__slug=slug,
                project__project_projectmember__member=request.user,
                project__project_projectmember__is_active=True,
                project__archived_at__isnull=True,
            )
            .select_related("actor", "actor__avatar_asset", "project", "issue")
            .distinct()
        )

        project_id = request.GET.get("project_id")
        if project_id:
            worklogs = worklogs.filter(project_id=project_id)

        actor_id = request.GET.get("actor_id")
        if actor_id:
            worklogs = worklogs.filter(actor_id=actor_id)

        date_from = parse_date(request.GET.get("date_from", "")) if request.GET.get("date_from") else None
        date_to = parse_date(request.GET.get("date_to", "")) if request.GET.get("date_to") else None
        if date_from:
            worklogs = worklogs.filter(logged_at__date__gte=date_from)
        if date_to:
            worklogs = worklogs.filter(logged_at__date__lte=date_to)

        rows = list(
            worklogs.values("issue_id", "issue__name", "issue__project_id", "project__name", "actor_id")
            .annotate(duration=Sum("duration"), worklog_count=Count("id"))
            .order_by("-duration")
        )

        user_totals_rows = list(
            worklogs.values("actor_id").annotate(duration=Sum("duration"), worklog_count=Count("id")).order_by("-duration")
        )

        monthly_rows = list(
            worklogs.annotate(month=TruncMonth("logged_at"))
            .values("month")
            .annotate(duration=Sum("duration"), worklog_count=Count("id"))
            .order_by("-month")
        )

        monthly_user_rows = list(
            worklogs.annotate(month=TruncMonth("logged_at"))
            .values("month", "actor_id")
            .annotate(duration=Sum("duration"), worklog_count=Count("id"))
            .order_by("-month", "-duration")
        )

        monthly_project_user_rows = list(
            worklogs.annotate(month=TruncMonth("logged_at"))
            .values("month", "project_id", "project__name", "project__is_unpaid", "actor_id")
            .annotate(duration=Sum("duration"), worklog_count=Count("id"))
            .order_by("-month", "project__name")
        )

        project_rows = list(
            worklogs.values(
                "project_id",
                "project__name",
                "project__budget_hours",
                "project__budget_months",
                "project__is_unpaid",
            )
            .annotate(duration=Sum("duration"), worklog_count=Count("id"))
            .order_by("-duration")
        )

        actor_ids = {row["actor_id"] for row in rows if row["actor_id"]}
        actor_ids |= {row["actor_id"] for row in user_totals_rows if row["actor_id"]}
        actor_ids |= {row["actor_id"] for row in monthly_user_rows if row["actor_id"]}
        actors = {
            user.id: UserLiteSerializer(user).data
            for user in User.objects.filter(id__in=actor_ids).select_related("avatar_asset")
        }
        workspace_members = {
            str(member.member_id): member
            for member in WorkspaceMember.objects.filter(workspace__slug=slug, is_active=True)
        }
        unpaid_actor_ids = {member_id for member_id, member in workspace_members.items() if member.is_unpaid}

        results = [
            {
                "issue_id": str(row["issue_id"]),
                "issue_name": row["issue__name"],
                "project_id": str(row["issue__project_id"]),
                "project_name": row["project__name"],
                "actor_id": str(row["actor_id"]) if row["actor_id"] else None,
                "actor_detail": actors.get(row["actor_id"]),
                "duration": row["duration"] or 0,
                "worklog_count": row["worklog_count"],
            }
            for row in rows
        ]

        user_totals = []
        for row in user_totals_rows:
            actor_key = str(row["actor_id"]) if row["actor_id"] else None
            workspace_member = workspace_members.get(actor_key) if actor_key else None
            user_totals.append(
                {
                    "actor_id": actor_key,
                    "actor_detail": actors.get(row["actor_id"]),
                    "workspace_member_id": str(workspace_member.id) if workspace_member else None,
                    "is_unpaid": bool(workspace_member.is_unpaid) if workspace_member else False,
                    "duration": row["duration"] or 0,
                    "worklog_count": row["worklog_count"],
                }
            )

        monthly_totals = [
            {
                "month": row["month"].strftime("%Y-%m"),
                "duration": row["duration"] or 0,
                "worklog_count": row["worklog_count"],
            }
            for row in monthly_rows
            if row["month"]
        ]

        monthly_user_totals = [
            {
                "month": row["month"].strftime("%Y-%m"),
                "actor_id": str(row["actor_id"]) if row["actor_id"] else None,
                "actor_detail": actors.get(row["actor_id"]),
                "duration": row["duration"] or 0,
                "worklog_count": row["worklog_count"],
            }
            for row in monthly_user_rows
            if row["month"]
        ]

        payments_qs = WorklogPayment.objects.filter(workspace__slug=slug, deleted_at__isnull=True).select_related(
            "actor"
        )
        if project_id:
            payments_qs = payments_qs.filter(project_id=project_id)
        if actor_id:
            payments_qs = payments_qs.filter(actor_id=actor_id)
        if date_from:
            payments_qs = payments_qs.filter(month__gte=date_from.strftime("%Y-%m"))
        if date_to:
            payments_qs = payments_qs.filter(month__lte=date_to.strftime("%Y-%m"))

        paid_by_key: dict = {}
        for payment in payments_qs:
            key = (str(payment.project_id), str(payment.actor_id), payment.month)
            bucket = paid_by_key.setdefault(key, {"duration": 0, "amount": Decimal("0")})
            bucket["duration"] += payment.duration or 0
            if payment.kind == WorklogPayment.KIND_PAYMENT and payment.amount is not None:
                bucket["amount"] += payment.amount

        payments = [
            {
                "id": str(payment.id),
                "project_id": str(payment.project_id),
                "actor_id": str(payment.actor_id) if payment.actor_id else None,
                "actor_detail": actors.get(payment.actor_id) or UserLiteSerializer(payment.actor).data,
                "month": payment.month,
                "kind": payment.kind,
                "duration": payment.duration or 0,
                "paid_at": payment.paid_at.isoformat() if payment.paid_at else None,
                "amount": str(payment.amount) if payment.amount is not None else None,
                "note": payment.note,
            }
            for payment in payments_qs
        ]

        monthly_project_user_totals = []
        for row in monthly_project_user_rows:
            if not row["month"]:
                continue
            month = row["month"].strftime("%Y-%m")
            project_key = str(row["project_id"]) if row["project_id"] else None
            actor_key = str(row["actor_id"]) if row["actor_id"] else None
            paid = paid_by_key.get((project_key or "", actor_key or "", month))
            monthly_project_user_totals.append(
                {
                    "month": month,
                    "project_id": project_key,
                    "project_name": row["project__name"],
                    "actor_id": actor_key,
                    "actor_detail": actors.get(row["actor_id"]),
                    "duration": row["duration"] or 0,
                    "worklog_count": row["worklog_count"],
                    "paid_duration": paid["duration"] if paid else 0,
                    "paid_amount": str(paid["amount"]) if paid else "0",
                    "project_is_unpaid": bool(row.get("project__is_unpaid")),
                    "actor_is_unpaid": bool(actor_key and actor_key in unpaid_actor_ids),
                }
            )

        total_logged_time = sum(row["duration"] for row in results)

        project_totals = [
            {
                "project_id": str(row["project_id"]) if row["project_id"] else None,
                "project_name": row["project__name"],
                "budget_hours": row["project__budget_hours"],
                "budget_months": row["project__budget_months"] or {},
                "is_unpaid": bool(row.get("project__is_unpaid")),
                "duration": row["duration"] or 0,
                "worklog_count": row["worklog_count"],
            }
            for row in project_rows
        ]

        return Response(
            {
                "group_by": "user-task",
                "total_logged_time": total_logged_time,
                "results": results,
                "user_totals": user_totals,
                "monthly_totals": monthly_totals,
                "monthly_user_totals": monthly_user_totals,
                "monthly_project_user_totals": monthly_project_user_totals,
                "payments": payments,
                "project_totals": project_totals,
            },
            status=status.HTTP_200_OK,
        )


class WorklogPaymentViewSet(BaseViewSet):
    """Admin-only CRUD for marking logged hours as paid (per project + actor + month)."""

    model = WorklogPayment
    serializer_class = WorklogPaymentSerializer

    def get_queryset(self):
        return WorklogPayment.objects.filter(workspace__slug=self.kwargs.get("slug")).select_related(
            "actor", "actor__avatar_asset"
        )

    @allow_permission([ROLE.ADMIN], level="WORKSPACE")
    def list(self, request, slug):
        queryset = self.get_queryset()
        project_id = request.GET.get("project_id")
        actor_id = request.GET.get("actor_id")
        month = request.GET.get("month")
        if project_id:
            queryset = queryset.filter(project_id=project_id)
        if actor_id:
            queryset = queryset.filter(actor_id=actor_id)
        if month:
            queryset = queryset.filter(month=month)
        return Response(WorklogPaymentSerializer(queryset, many=True).data)

    @allow_permission([ROLE.ADMIN], level="WORKSPACE")
    def create(self, request, slug):
        workspace = Workspace.objects.get(slug=slug)
        project = Project.objects.filter(
            id=request.data.get("project"), workspace=workspace, archived_at__isnull=True
        ).first()
        actor = User.objects.filter(id=request.data.get("actor")).first()
        month = (request.data.get("month") or "").strip()
        if not project or not actor or not month:
            return Response(
                {"error": "project, actor and month are required."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        serializer = WorklogPaymentSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
        serializer.save(workspace=workspace, project=project, actor=actor, month=month, created_by=request.user)
        return Response(serializer.data, status=status.HTTP_201_CREATED)

    @allow_permission([ROLE.ADMIN], level="WORKSPACE")
    def partial_update(self, request, slug, pk):
        payment = self.get_queryset().filter(pk=pk).first()
        if not payment:
            return Response({"error": "Not found."}, status=status.HTTP_404_NOT_FOUND)
        serializer = WorklogPaymentSerializer(payment, data=request.data, partial=True)
        if serializer.is_valid():
            serializer.save(updated_by=request.user)
            return Response(serializer.data)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    @allow_permission([ROLE.ADMIN], level="WORKSPACE")
    def destroy(self, request, slug, pk):
        payment = self.get_queryset().filter(pk=pk).first()
        if not payment:
            return Response({"error": "Not found."}, status=status.HTTP_404_NOT_FOUND)
        payment.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
