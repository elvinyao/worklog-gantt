# 系统 Spec（`worklog-gantt`）

> 状态：**已确认**（2026-12-26）。第 1–5 节描述现状（As-Is，依据源码）；第 6–8 节是已确认的目标（To-Be），按 [BACKLOG.md](./BACKLOG.md) 的条目和顺序实施，尚未实施。
> 现有原则文档 [PRODUCT.md](./PRODUCT.md)、[DESIGN.md](./DESIGN.md)、[SECURITY.md](./SECURITY.md) 在对应条目实施时同步修改；在那之前描述的仍是当前行为。

## 1. 定位

| 项 | 现状 | 目标 |
| --- | --- | --- |
| 用户 | 一个 3–10 人工程团队，自己部署自己用 | 任何用内网 Jira / Confluence / Mattermost 类工具的小团队，10 分钟装好 |
| 形态 | 单容器自托管，`./data` 保存全部状态 | 不变。不做 SaaS、多租户、计费 |
| 差异点 | 工作日与日本假日排期、Confluence 报告、每日摘要、零构建前端 | 保持，并把「只适合我们」的硬编码参数化 |

## 2. 现状架构

```text
浏览器（原生 ES modules，无构建）
  app.js ── ui/gantt.js, ui/modals/*      DOM 与交互
         └─ core/*.js                      纯逻辑（Node 可单测）：calendar, gantt_helpers, report, i18n, api
        │  fetch /api/*（会话 cookie，expected_rev 乐观并发）
FastAPI（backend/main.py：lifespan、安全头/CSP、统一错误、no-cache 静态资源）
  api/      auth, board, boards, admin, backup, recurring, templates, notifications, share, dependencies   薄路由
  domain/   scheduler, holidays, jp_holidays, recurring, reminders, schemas    业务规则
  services/ backup, notifiers/{base,mattermost,webhooks,email,markup}                                备份与外部适配器
  core/     config, db（schema + 增量迁移）, errors, auth（会话、限流、RBAC）
        │
./data  wbs.db（SQLite WAL）· holidays.json · backups/
后台循环：每日备份与快照维护、提醒检查、启动时物化循环任务
可选：extension/（MV3 扩展，用浏览器已有会话预览 Jira / Confluence）
```

分层约束见 [AGENTS.md](../AGENTS.md)：`api` 只依赖下层，`domain` 不依赖 `api`，前端纯逻辑放 `core/`。

## 3. 现状数据模型

SQLite 共 12 张表（`backend/core/db.py`）。

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `meta` | `key`, `value` | `schema_version`、`app_version` 等（旧的全局 `board_rev` 只在迁移时读一次） |
| `boards` | `id`, `name`, `rev`, `sort_order`, `archived_at` | 看板；`rev` 是该看板的乐观并发版本号；id 1 是默认看板 |
| `users` | `username`, `display_name`, `role ∈ {admin,user}`, `color`, `chat_handle` | 本地账号 |
| `sessions` | `token`, `user_id`, `expires_at` | 服务器端会话；备份时清空 |
| `task_types` | `name`, `names_json`, `color`, `sort_order` | 一个名称 + 可选的各语言显示名 |
| `tasks` | `id`(UUID), `kind ∈ {group,task}`, `parent_id`, `owner_id`, `type_id`, `status ∈ {todo,in_progress,done}`, `progress 0–100`, `is_milestone`, `start_date`, `duration_days ≥ 1`, `row_index`, `lane_index`, `lanes`, `archived_at`, `archive_batch_id`, `recurring_rule_id`, `occurrence_date`, `reminder_enabled`, `reminder_note`, `custom_fields_json` | 看板核心；`custom_fields_json` 只存 `[{field_id, value}]`（下拉项目存选项 id） |
| `board_fields` | `id`, `board_id`, `label`, `type ∈ {text,url,date,datetime,select}`, `options_json`, `position` | 看板共用的自定义项目定义；同一看板内名称唯一，类型不可改。接口读写任务时仍用自带定义的形式 `{id,label,type,value,options?}`，快照 / 模板 / JSON 备份因此不依赖这张表 |
| `snapshots` | `snapshot_date`, `kind`(manual / daily / pre_restore), `payload_json` | 整板快照 |
| `recurring_rules` | `cron_expr`, `horizon_days`, `parent_id`, `owner_id`, `enabled` | 5 段 cron |
| `task_templates` | `group_name`, `group_duration_days`, `children_json` | 父子模板 |
| `notification_channels` | `plugin_type`, `config_json`, `schedule_time`, `days_before_end`, `events_json`, `template_text` | 通知频道 |
| `task_dependencies` | `board_id`, `predecessor_id`, `successor_id`, `lag_days` | Finish-to-Start 依赖（间隔为工作日）；每对任务唯一 |
| `share_links` | `kind` (`view` / `ical`), `board_id`, `owner_id`, `token_hash`, `expires_at`, `revoked_at`, `use_count` | 分享链接与日历订阅（只存令牌哈希） |
| `notification_logs` | `channel_id`, `task_id`, `event_type`, `fire_date`, `status` | 发送日志与每日封印 |
| `audit_logs` | `username`, `action`, `target_id`, `ip_address`, `detail_json` | 审计 |

现状的结构性事实：

- **多看板**：`tasks`、`snapshots`、`recurring_rules` 各带 `board_id`（默认 1），版本号在 `boards.rev`，每块看板各自递增。用户、任务类型、假日、模板、通知频道全实例共享。
- **任务之间没有依赖关系**：没有前置/后续表，排期完全靠人工拖动。
- **布局是数据的一部分**：`row_index`（顶层行）、`lane_index`（子泳道）由服务器持久化；日期不重叠的任务可以合并在同一行。
- **进度**：父任务进度由子任务平均得出并落库。

## 4. 现状排期规则

- **工作日日历**：`WorkingCalendar(holidays, workdays)`。周一到周五且不在假日集合内为工作日；`workdays`（特别出勤）优先级最高，可覆盖周末和法定假日。
- **工期**：`duration_days` 按工作日计，结束日由 `end_date()` 推出，不存储。
- **校验**：同一行/泳道内日期不得重叠；子任务必须落在父任务区间内（`validate_tasks_scoped`）。
- **放置**：新建和套用模板用 `placement="top"`（第 0 行 / 第 0 泳道，原有项原子下移）；循环任务物化用 `placement="pack"`（横向紧排）。
- **移动**：`apply_move(..., insert=...)` 与前端 `applyDragPreview()` 必须逐条镜像。
- **假日变更**：`detect_board_conflicts` 找出因假日变化而失效的任务，`repair_board_conflicts` 一键修复。
- **并发**：所有看板写操作在 `DB_LOCK` + `BEGIN IMMEDIATE` 内，校验 `expected_rev`，成功后 `bump_board_rev`；冲突返回 `409 BOARD_CONFLICT`。

## 5. 现状权限与 API

权限只有两级，由 `get_current_user` / `require_admin` 两个依赖决定：

| 能力 | admin | user（成员） |
| --- | --- | --- |
| 看板、归档、快照、模板、循环规则、假日：读取 | ✓ | ✓ |
| 任务增删改、移动、排序、层级转换、归档、快照创建与恢复 | ✓（需先打开编辑模式） | ✗ |
| 改自己名下任务的状态、进度、备注、自定义字段值 | ✓ | ✓（需先打开编辑模式） |
| 把看板已有的自定义项目加到自己名下的任务上 | ✓ | ✓（需先打开编辑模式；不能新建、改名、改选项，保存后不能移除） |
| 用户、任务类型、假日、通知、备份、审计日志：管理 | ✓ | ✗ |
| 改自己的颜色和密码、导出报告 | ✓ | ✓ |

API 分组（均在 `/api` 下）：

| 分组 | 端点 |
| --- | --- |
| 认证 | `POST auth/login`、`POST auth/logout`、`GET auth/me`、`PATCH users/me/color`、`PATCH users/me/password` |
| 看板管理 | `GET boards`（所有登录用户；成员看不到已归档的）、`POST boards`、`PATCH boards/{id}`（改名）、`POST boards/{id}/archive`、`POST boards/{id}/unarchive`（均限管理员） |
| 看板 | 本行及「任务」「快照」「循环任务」各端点、模板的 `from-group` 与 `apply`，都接受 `?board=<id>`；不带则是默认看板，不存在返回 `404 BOARD_NOT_FOUND`，已归档看板的写操作返回 `409 BOARD_ARCHIVED`。`GET board`（响应含 `board` 与 `boards`）、`POST board/repair`、`PUT board/tasks/move`、`PUT board/tasks/reorder`、`PUT board/state`（撤销 / 重做：把未归档任务恢复到浏览器之前看到的状态；必须带 `expected_rev`，期间有他人改动则 409） |
| 任务 | `POST tasks`、`PATCH/DELETE tasks/{id}`、`DELETE fields/{id}`（从看板删除一个自定义项目及所有任务上的值，管理员，不可撤销）、`PUT tasks/{id}/hierarchy`（层级转换：`kind` + `parent_id` 指定目标，临时任务 / 父任务 / 某父任务的子任务之间互转；日期不变，必要时撑开父任务；仍有子任务、已归档子任务或循环规则的父任务返回 `409 GROUP_NOT_EMPTY`；可撤销）、`POST tasks/{id}/archive`、`POST tasks/{id}/unarchive`、`GET tasks/archived` |
| 快照 | `GET/POST snapshots`、`GET snapshots/by-date`、`GET snapshots/{id}`、`POST snapshots/{id}/restore`、`POST snapshots/{id}/restore-task/{task_id}` |
| 管理 | `users`、`task-types`、`holidays`（含 `import-csv`、`sync`；旧路径 `sync-google` 保留）、`admin/audit-logs` |
| 备份 | `list`、`run`、`db`、`json`、`files/{name}`、`restore/db`、`restore/json` |
| 循环任务 | CRUD、`preview`、`materialize` |
| 模板 | CRUD、`from-group/{id}`、`{id}/apply` |
| 通知 | `plugins`、`channels`（增删改，含 `preview`、`test`）、`run`、`logs` |
| 系统 | `GET health`、`GET version` |

## 6. 目标 Spec：产品化六个方向

每条对应 BACKLOG 里的一组条目（括号内为 ID 前缀）。

### 6.1 成员可更新自己的任务（`M`）

- 成员对 **owner 是自己** 的任务可以修改：`status`、`progress`、`note`、自定义字段的值（按决策 D-1；不能增删字段、改字段名或选项）。**已实现。**
- 成员**不能**修改：日期、工期、行/泳道位置、负责人、类型、里程碑标记，也不能新建、删除、归档。排期仍由管理员掌握。
- 成员同样默认只读，需打开编辑模式；所有修改写审计日志并走 `expected_rev`。
- 父任务进度继续由子任务自动平均。
- 不引入逐任务 ACL：规则只有「是不是 owner」这一条。

### 6.2 首次启动体验（`O`）

- 全新数据库启动时进入**初始化向导**，在创建管理员账号之前不提供任何其他功能。
- 向导内容（**已实现**，单页）：管理员账号与密码、界面语言（登录页已有的切换）、是否载入示例数据；显示服务器时区。时区仍由环境变量 `TZ` 决定、假日来源仍在「管理设置 → 假日」里改，向导不提供修改——时区可配置要等设置入库，假日来源随 I-03 一起做。
- 密码下限 8 个字符；管理员代建或重置的账号首次登录必须先改密（**已实现**）。
- 空看板对管理员显示三个入口：新建第一个任务、从模板创建、从备份恢复（**已实现**）；阶段 4 起再加第四个入口「从 CSV 导入」（**已实现**，见 G-09：`POST /api/tasks/import-csv`，看板范围，管理员，multipart `file` + 可选 `dry_run=1`，全有或全无，行错误以 `errors[{row,message}]` 返回）。
- 不再内置 `admin123` / `user123` 默认密码；`ADMIN_PASSWORD` 环境变量保留，用于无人值守部署（设置后跳过第一步）。
- 示例数据改为显式选择，默认不载入。

### 6.3 可发布、可升级（`R`）

- 语义化版本（`MAJOR.MINOR.PATCH`），版本标签显示「版本号 + 构建时间」。
- 发布预构建镜像和 `CHANGELOG.md`，升级步骤固定为「拉镜像、重启」。
- `meta` 记录 `schema_version`。启动迁移前自动做一次 `pre-upgrade` 备份；迁移失败时拒绝启动并提示用该备份回滚。
- 数据库版本高于程序版本（降级）时拒绝启动。
- 以上四条**已实现**（0.2.0）：版本号在 `backend/__init__.py`，`SCHEMA_VERSION` 在 `backend/core/db.py`；`GET /api/health` 返回数据库与两个后台循环的状态，数据库不可用或循环停止时回 `503`。操作步骤见 [UPGRADE.md](./UPGRADE.md)。

### 6.4 去掉只适合单一团队的硬编码（`I`）

- **语言**：增加英文，三语 key 完全对齐。任务类型名从 `name_ja` / `name_zh` 两列改为不绑定语言的结构（已实现：`name` + `names`）。
- **假日**：假日来源改为「任意国家/地区的 iCal 源 + CSV」，日本作为预置项之一。法定假日分类过滤规则可配置。
- **通知**：在现有插件注册表上增加 Slack、Teams、通用 Webhook、SMTP 邮件；摘要格式按插件能力降级（不支持表格的渠道输出列表）。**已实现（阶段 4）**：渠道可增删（最多 10 个，最后一个不可删）；邮件渠道按负责人分别发送，收件地址取 `users.email`（只对管理员返回），没有地址的负责人跳过；插件声明的密钥字段（SMTP 密码）接口只返回 `<字段>_set`，更新时留空表示不变。
- **工作周**：每周工作日可配置（默认周一到周五）。已实现：`holidays.json` 的 `work_week`（0 = 周一 … 6 = 周日），`WorkingCalendar.work_week` 与前端 `makeCalendarSet(..., workWeek)` 同步。

### 6.5 多看板（`B`）

- 同一实例、同一批用户、多块看板。不引入组织或工作区层级，不做按看板的成员权限。
- 每块看板独立拥有：任务、快照、循环规则、`board_rev`、归档。
- 全实例共享：用户、任务类型、假日、模板、通知插件配置（频道可选择绑定的看板）。
- URL 带看板标识；旧链接（无标识）落到默认看板。
- 现有数据迁移为「默认看板」，不丢任何内容。
- **已实现（阶段 3）**：看板标识是查询参数 `?board=<id>`；看板只归档不删除，归档后只读，后台任务（每日快照、循环任务物化、提醒）跳过它；默认看板不可归档；上限 50 块。通知频道的 `config.board_ids` 为空表示全部看板，摘要在多块看板有内容时按看板分段。JSON 备份 `format_version: 3` 带 `boards` 和各记录的 `board_id`，v1 / v2 文件恢复到默认看板。

### 6.6 对外只读输出（`S`）

- **iCal 订阅**：每块看板、每个负责人可生成带随机令牌的只读 `.ics` 地址（任务和里程碑作为全天事件）。**已实现（阶段 4）**：`GET /api/ical/<令牌>.ics`。
- **只读分享链接**：带随机令牌的免登录看板视图，可设过期时间，可随时撤销；不暴露备注、自定义字段、审计信息以外的管理入口。**已实现（阶段 4）**：页面 `/share/<令牌>`，数据 `GET /api/share/<令牌>/board`；管理接口 `GET / POST / DELETE /api/share-links`（按看板）；整个功能由 `SHARE_LINKS_ENABLED` 控制，默认关闭；JSON 恢复后所有链接失效。
- 令牌只存哈希；访问写审计日志；默认关闭，由管理员按看板开启。

## 7. 目标 Spec：成熟甘特产品的通用能力（`G`）

参考 MS Project、Smartsheet、TeamGantt、GanttPRO、Jira Timeline 这一类产品共有的思路，按「和本产品小团队定位的契合度」筛选。

| 能力 | 成熟产品里的作用 | 本产品的取舍 |
| --- | --- | --- |
| 任务依赖（前置 → 后续） | 排期的骨架，改一处联动下游 | **做**，只做 Finish-to-Start + 可选间隔天数；画连线；前置延后时提示并可一键顺延下游 |
| 基线对比（计划 vs 实际） | 回答「比原计划晚了多少」 | **做**，直接复用现有快照：选一个快照作为基线，在任务条下方画灰色原计划条 |
| 撤销 / 重做 | 直接操作类界面的安全网 | **做**，会话内多步撤销；现在只有归档后的撤销提示 |
| 负载视图 | 看谁在哪天任务过多 | **做轻量版**：按负责人汇总每日并行任务数的热力行，不做工时容量模型 |
| 搜索与保存的视图 | 任务多了以后的定位手段 | **做**：按名称搜索；把当前筛选组合存为命名视图 |
| 多选批量操作 | 批量改负责人、状态、整体平移 | **做** |
| 导出 | 给不登录的人看 | **做** CSV 与打印/PDF 样式；PNG 不做 |
| CSV 导入任务 | 从表格迁移的入口 | **做**，用于新团队冷启动 |
| 任务评论 / 动态 | 围绕任务的沟通 | **暂不做**：团队已有 Mattermost / Jira，避免功能膨胀 |
| 关键路径、资源均衡、成本、工时表 | 大型项目管理 | **不做**：超出 3–10 人团队的需要 |
| 状态看板视图（Kanban） | 按状态分列查看 | **整板视图不做**（D-2）：产品名去掉 Kanban，主视图只有 Gantt。**父任务内的看板已实现**（G-14，2026-12-29）：父任务的子任务按 未着手 / 进行中 / 完成 三列显示为卡片，拖动或点卡片上的箭头换列即改状态；不新增接口和表，移动就是 `PATCH /api/tasks/{id}` 的 `status`（离开「完成」时附带 `progress`），权限与任务对话框里改状态相同；地址带 `?kanban=<父任务 id>`；分享链接不提供 |

## 8. 目标 Spec：UI 与设计系统（`UI`）

- 设计体系选型、Design Tokens、响应式断点和审查流程见 [DESIGN.md](./DESIGN.md) 与 [`.agents/skills/design/SKILL.md`](../.agents/skills/design/SKILL.md)。
- 主体系 **IBM Carbon**（信息密集型数据界面的布局与密度方法），间距采用 **Fluent 2** 的 4px 梯度，交互状态与触控尺寸参考 Fluent 2 / Apple HIG，窗口断点思路参考 Material 3。
- 支持级别目标：≥1056px 完整编辑；672–1055px 完整查看 + 精简工具栏；<672px 只读查看。
- 2026-12-26 基线审查的问题和改修项列在 BACKLOG 的 `UI` 组。

## 9. 不变的约束

以下在所有目标条目里都保持不变：

- 零前端构建、单容器、SQLite、`./data` 即全部状态。
- 服务器不保存任何第三方个人令牌。
- 迁移只增不减，兼容旧数据库和旧 JSON 备份。
- 前后端拖拽规则镜像、乐观并发、写操作事务顺序。
- 不做多租户、计费、逐任务 ACL、SSO 代理。
