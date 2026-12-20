// Bilingual i18n dictionary (Japanese & Chinese) and localized formatting helpers

const STORAGE_KEY = 'wbs_lang';

const WEEKDAYS = {
  ja: ['日', '月', '火', '水', '木', '金', '土'],
  zh: ['日', '一', '二', '三', '四', '五', '六'],
};

const DICT = {
  ja: {
    appTitle: 'WBS ガントカンバン',
    // Auth
    username: 'ユーザー名',
    password: 'パスワード',
    loginBtn: 'ログイン',
    logout: 'ログアウト',
    loggingIn: 'ログイン中...',
    // Header
    roleAdmin: '管理者',
    roleUser: 'メンバー',
    myColorTooltip: '自分の担当色を変更',
    changePassword: 'パスワード変更',
    adminSettings: '管理設定',
    themeToggle: 'テーマ切替',
    // Toolbar
    hideWeekends: '土日を隠す',
    hideHolidays: '祝日を隠す',
    scaleDay: '日',
    scaleWeek: '週',
    scaleMonth: '月',
    scaleQuarter: '四半期',
    today: '今日',
    zoomOut: '縮小',
    zoomIn: '拡大',
    historyLabel: '履歴',
    latestEditing: '最新',
    viewByDate: '日付で表示',
    backToLatest: '最新に戻る',
    restoreSnapshotBtn: 'このバージョンに戻す',
    restoreSnapshotConfirm: '置換を実行（{count}件）',
    restoreSnapshotDone: 'スナップショットを復元しました',
    restoreSingleTaskTooltip: 'このタスクを最新に復元',
    restoreSingleTaskDone: 'タスク「{name}」を復元しました',
    snapKindDaily: '自動',
    snapKindPreRestore: '復元前',
    pushMemoPlaceholder: 'メモ',
    pushBtn: 'Push',
    pushSuccess: 'スナップショット v{version} を保存しました',
    repairBtn: '範囲内に戻す ({count})',
    repairDone: '{count}件のずれを修正しました',
    reportBtn: 'レポート',
    templatesBtn: 'テンプレート',
    recurringBtn: '定期',
    // Quick Add
    taskNamePlaceholder: 'タスク名',
    targetTemp: '臨時タスク',
    targetNewGroup: '新規の親タスク',
    targetChildOf: '「{name}」の子タスク',
    targetSearchPlaceholder: '検索...',
    targetNoMatch: '該当なし',
    daysUnit: '日',
    workDaysLabel: '工数',
    typeLabel: '種別',
    addBtn: '追加',
    editBtn: '編集',
    deleteBtn: '削除',
    archiveBtn: 'アーカイブ',
    confirmArchiveBtn: '確認: {name}',
    undoBtn: '元に戻す',
    taskArchived: '「{name}」をアーカイブしました',
    taskRestored: 'アーカイブから復元しました',
    // Legend
    statusTodo: '未着手',
    statusInProgress: '進行中',
    statusDone: '完了',
    archivedFilterLabel: 'アーカイブ済み',
    archivedFilterTooltip: 'アーカイブ済みタスクを表示/非表示',
    archivedSectionTitle: 'アーカイブ済み',
    // Table & Gantt
    colTask: 'タスク',
    colOwner: '担当',
    colDays: '工数',
    emptyBoard: 'タスクがまだありません',
    newLaneDropHint: '+',
    collapseAll: 'すべて折りたたむ',
    expandAll: 'すべて展開',
    collapseGroup: '折りたたむ',
    expandGroup: '展開',
    cycleStatusTooltip: 'クリックでステータス切替',
    filterTooltip: 'クリックで強調表示',
    // Kinds
    kindGroup: '親タスク',
    kindChild: '子タスク',
    kindTemp: '臨時タスク',
    // Task Detail Modal
    taskDetailTitle: 'タスク詳細',
    taskEditTitle: 'タスク編集',
    fieldParent: '親タスク',
    fieldName: 'タスク名',
    fieldType: 'タスク種別',
    fieldOwner: '担当者',
    fieldStatus: 'ステータス',
    fieldStartDate: '開始日',
    fieldDuration: '工数',
    fieldEndDate: '終了日',
    fieldNote: 'メモ',
    fieldCustomFields: 'カスタム項目',
    cfAddPropBtn: '+ プロパティを追加',
    cfLabelPlaceholder: 'プロパティ名',
    cfEmptyVal: '空',
    cfOpenLink: 'リンクを開く',
    cfTypeLabel: 'タイプ',
    cfTypeText: 'テキスト',
    cfTypeUrl: 'URL',
    cfTypeDate: '日付',
    cfTypeDatetime: '日時',
    cfTypeSelect: 'ドロップダウン',
    cfDefaultSelectName: '選択',
    cfSelectSearchPlaceholder: 'オプションを検索または作成',
    cfSelectCreateOption: '+ 作成「{name}」',
    cfSelectClear: '選択解除',
    cfOptionNamePlaceholder: 'オプション名',
    cfOptionEditTitle: 'オプション編集',
    fieldReminder: 'リマインダー',
    reminderEnabledLabel: '通知 ON',
    reminderNotePlaceholder: '追加メッセージ',
    groupSummary: '{count}件 · {days}日',
    shiftChildrenLabel: '子タスクも同期移動',
    saveAsTemplateBtn: 'テンプレート保存',
    templateSaved: 'テンプレート「{name}」を保存しました',
    templateApplied: 'テンプレート「{name}」を適用しました',
    templateDeleted: 'テンプレートを削除しました',
    templatesTitle: 'テンプレート',
    tplName: 'テンプレート名',
    tplGroupName: '親タスク名',
    tplGroupDays: '親工数',
    tplChildren: '子タスク',
    tplOffset: '開始オフセット',
    tplLane: 'レーン',
    tplAddChild: '+ 子タスク',
    tplApplyBtn: '適用',
    tplApplyStartDate: '開始日',
    tplNewBtn: '新規テンプレート',
    tplEmpty: 'なし',
    // Recurring Cron Modal
    recurringTitle: '定期タスク',
    recCron: 'Cron式',
    recHorizon: '先読み日数',
    recPresetWeeklyMon: '毎週月曜',
    recPresetWeeklyFri: '毎週金曜',
    recPresetMonthly1: '毎月1日',
    recPresetQuarterly: '四半期初日',
    recPreview: '次回予定',
    recNoRuns: '予定なし',
    recMaterializeBtn: '今すぐ生成',
    recMaterialized: '{count}件生成しました',
    recCreated: '定期ルールを作成しました（{count}件追加）',
    recUpdated: '定期ルールを更新しました',
    recDeleted: '定期ルールを削除しました',
    recArchiveFuture: '未着手の将来タスクもアーカイブ',
    recTargetTop: '臨時タスク',
    recEnabled: '有効',
    recEmpty: 'なし',
    saveBtn: '保存',
    cancelBtn: 'キャンセル',
    closeBtn: '閉じる',
    taskCreated: 'タスクを追加しました',
    taskUpdated: 'タスクを更新しました',
    taskDeleted: 'タスクを削除しました',
    colorUpdated: '担当色を更新しました',
    // Password Modal
    changePasswordTitle: 'パスワード変更',
    currentPassword: '現在のパスワード',
    newPassword: '新しいパスワード',
    confirmPassword: '新しいパスワード（確認）',
    passwordMismatch: '新しいパスワードが一致しません',
    passwordTooShort: 'パスワードは4文字以上で入力してください',
    passwordUpdated: 'パスワードを変更しました',
    // Report Modal
    reportTitle: 'レポート出力',
    reportFormatText: 'テキスト / Markdown',
    reportFormatWiki: 'Confluence Wiki',
    reportIncludeDone: '完了を含む',
    reportIncludeCustom: 'カスタム項目を含む',
    reportFilteredOnly: '絞り込み中のみ',
    reportTempSection: '【臨時タスク】',
    reportCopyBtn: 'コピー',
    reportDownloadBtn: 'ダウンロード',
    reportCopied: 'クリップボードにコピーしました',
    // Admin Modal
    adminModalTitle: '管理設定',
    tabUsers: 'ユーザー',
    tabTaskTypes: 'タスク種別',
    tabHolidays: '祝日',
    tabTemplates: 'テンプレート',
    tabRecurring: '定期タスク',
    tabNotifications: '通知',
    tabArchive: 'アーカイブ',
    tabBackup: 'バックアップ',
    // Admin Users
    colUsername: 'ユーザー名',
    colDisplayName: '表示名',
    colChatHandle: 'Mattermost',
    chatHandlePlaceholder: '@handle',
    colRole: '権限',
    colColor: 'カラー',
    colResetPassword: '新パスワード',
    colActions: '操作',
    resetPasswordPlaceholder: '新パスワード',
    userCreated: 'ユーザーを追加しました',
    userUpdated: 'ユーザーを更新しました',
    userDeleted: 'ユーザーを削除しました',
    confirmDeleteUser: 'ユーザー「{name}」を削除しますか？',
    // Admin Task Types
    colNameJa: '日本語名',
    colNameZh: '中国語名',
    colSortOrder: '表示順',
    typeCreated: 'タスク種別を追加しました',
    typeUpdated: 'タスク種別を更新しました',
    typeDeleted: 'タスク種別を削除しました',
    confirmDeleteType: 'タスク種別「{name}」を削除しますか？',
    // Admin Holidays
    holidaysStatutory: '法定祝日',
    holidaysCompany: '会社休日',
    holidayNamePlaceholder: '名称',
    importCsvBtn: 'CSV取込',
    syncGoogleBtn: 'Google同期',
    rawJsonBtn: 'JSON',
    csvImported: '{count}件の祝日を取込みました',
    googleSynced: '法定祝日を{count}件同期しました',
    holidaysSaved: '祝日設定を保存しました',
    // Admin Notifications
    notifEnabled: '有効',
    notifTestBtn: 'テスト送信',
    notifRunBtn: '今すぐチェック',
    notifWebhookUrl: 'Webhook URL',
    notifScheduleTime: '送信時刻',
    notifChannel: 'チャンネル',
    notifUsername: '投稿者名',
    notifEventEndToday: '終了日当日',
    notifEventBeforeEnd: '終了 N 営業日前',
    notifEventOverdue: '期限超過',
    notifEventStartToday: '開始日当日',
    notifTemplate: 'テンプレート',
    notifPreview: 'プレビュー',
    notifLogs: '送信履歴',
    notifNoLogs: 'なし',
    notifSaved: '通知設定を保存しました',
    notifTestSent: 'テスト通知を送信しました',
    notifRunDone: '送信 {sent} / 失敗 {failed} / スキップ {skipped}',
    // Admin Archive
    archiveEmpty: 'なし',
    archiveUnarchiveBtn: '復元',
    archivePurgeBtn: '完全削除',
    confirmPurgeTask: '「{name}」を完全に削除しますか？',
    colArchivedAt: 'アーカイブ日時',
    // Admin Backup
    downloadDbBtn: 'SQLite DB',
    downloadJsonBtn: 'JSON',
    runBackupNowBtn: '今すぐバックアップ',
    backupRunSuccess: 'バックアップを作成しました',
    rollingBackupsTitle: '自動バックアップ',
    noBackups: 'なし',
    colFilename: 'ファイル名',
    colBackupKind: '種類',
    colSize: 'サイズ',
    colCreatedAt: '作成日時',
    downloadBtn: '取得',
    restoreTitle: '復元',
    restoreDbBtn: 'DB 復元',
    restoreJsonBtn: 'JSON 復元',
    selectFileFirst: 'ファイルを選択してください',
    confirmRestoreDb: '選択した SQLite DB ファイルで現在のデータを完全に置き換えます。よろしいですか？',
    confirmRestoreJson: '選択した JSON ファイルで現在のデータと祝日設定を完全に置き換えます。よろしいですか？',
    restoreSuccess: 'データを復元しました。最新状態を再読み込みしました。',
    // Confirm Modal
    confirmTitle: '確認',
    confirmOk: '実行する',
    // Validation
    nameRequired: '名前を入力してください',
  },
  zh: {
    appTitle: 'WBS 甘特看板',
    // Auth
    username: '用户名',
    password: '密码',
    loginBtn: '登录',
    logout: '退出登录',
    loggingIn: '登录中...',
    // Header
    roleAdmin: '管理员',
    roleUser: '成员',
    myColorTooltip: '修改自己的负责人颜色',
    changePassword: '修改密码',
    adminSettings: '管理设置',
    themeToggle: '切换主题',
    // Toolbar
    hideWeekends: '隐藏周末',
    hideHolidays: '隐藏节假日',
    scaleDay: '日',
    scaleWeek: '周',
    scaleMonth: '月',
    scaleQuarter: '季度',
    today: '今天',
    zoomOut: '缩小',
    zoomIn: '放大',
    historyLabel: '历史',
    latestEditing: '最新',
    viewByDate: '按日期查看',
    backToLatest: '返回最新',
    restoreSnapshotBtn: '恢复此版本',
    restoreSnapshotConfirm: '确认替换（{count} 项）',
    restoreSnapshotDone: '已恢复快照',
    restoreSingleTaskTooltip: '将该任务恢复到最新看板',
    restoreSingleTaskDone: '已恢复任务「{name}」',
    snapKindDaily: '自动',
    snapKindPreRestore: '恢复前',
    pushMemoPlaceholder: '备注',
    pushBtn: 'Push',
    pushSuccess: '已保存快照 v{version}',
    repairBtn: '拉回范围 ({count})',
    repairDone: '已修复 {count} 处冲突',
    reportBtn: '报告',
    templatesBtn: '模板',
    recurringBtn: '定期',
    // Quick Add
    taskNamePlaceholder: '任务名',
    targetTemp: '临时任务',
    targetNewGroup: '新建父任务',
    targetChildOf: '「{name}」的子任务',
    targetSearchPlaceholder: '搜索...',
    targetNoMatch: '无匹配',
    daysUnit: '天',
    workDaysLabel: '工时',
    typeLabel: '类型',
    addBtn: '添加',
    editBtn: '编辑',
    deleteBtn: '删除',
    archiveBtn: '归档',
    confirmArchiveBtn: '确认: {name}',
    undoBtn: '撤销',
    taskArchived: '已归档「{name}」',
    taskRestored: '已从归档恢复',
    // Legend
    statusTodo: '待办',
    statusInProgress: '进行中',
    statusDone: '已完成',
    archivedFilterLabel: '已归档',
    archivedFilterTooltip: '显示/隐藏已归档任务',
    archivedSectionTitle: '已归档',
    // Table & Gantt
    colTask: '任务',
    colOwner: '负责人',
    colDays: '工时',
    emptyBoard: '暂无任务',
    newLaneDropHint: '+',
    collapseAll: '全部折叠',
    expandAll: '全部展开',
    collapseGroup: '折叠',
    expandGroup: '展开',
    cycleStatusTooltip: '点击切换状态',
    filterTooltip: '点击高亮筛选',
    // Kinds
    kindGroup: '父任务',
    kindChild: '子任务',
    kindTemp: '临时任务',
    // Task Detail Modal
    taskDetailTitle: '任务详情',
    taskEditTitle: '编辑任务',
    fieldParent: '所属父任务',
    fieldName: '任务名称',
    fieldType: '任务类型',
    fieldOwner: '负责人',
    fieldStatus: '状态',
    fieldStartDate: '开始日期',
    fieldDuration: '工时',
    fieldEndDate: '结束日期',
    fieldNote: '备注',
    fieldCustomFields: '自定义字段',
    cfAddPropBtn: '+ 添加属性',
    cfLabelPlaceholder: '属性名',
    cfEmptyVal: '空',
    cfOpenLink: '打开链接',
    cfTypeLabel: '类型',
    cfTypeText: '文本',
    cfTypeUrl: 'URL',
    cfTypeDate: '日期',
    cfTypeDatetime: '日期时间',
    cfTypeSelect: '下拉选项',
    cfDefaultSelectName: '选项',
    cfSelectSearchPlaceholder: '搜索或新建选项',
    cfSelectCreateOption: '+ 创建「{name}」',
    cfSelectClear: '清空',
    cfOptionNamePlaceholder: '选项名称',
    cfOptionEditTitle: '编辑选项',
    fieldReminder: '提醒',
    reminderEnabledLabel: '开启提醒',
    reminderNotePlaceholder: '追加提醒内容',
    groupSummary: '{count} 项 · {days} 天',
    shiftChildrenLabel: '同步平移子任务',
    saveAsTemplateBtn: '存为模板',
    templateSaved: '已保存模板「{name}」',
    templateApplied: '已应用模板「{name}」',
    templateDeleted: '已删除模板',
    templatesTitle: '模板',
    tplName: '模板名',
    tplGroupName: '父任务名',
    tplGroupDays: '父工时',
    tplChildren: '子任务',
    tplOffset: '起始偏移',
    tplLane: '泳道',
    tplAddChild: '+ 子任务',
    tplApplyBtn: '应用',
    tplApplyStartDate: '开始日期',
    tplNewBtn: '新建模板',
    tplEmpty: '暂无',
    // Recurring Cron Modal
    recurringTitle: '定期任务',
    recCron: 'Cron 表达式',
    recHorizon: '预生成天数',
    recPresetWeeklyMon: '每周一',
    recPresetWeeklyFri: '每周五',
    recPresetMonthly1: '每月1日',
    recPresetQuarterly: '每季首日',
    recPreview: '下次排期',
    recNoRuns: '无排期',
    recMaterializeBtn: '立即生成',
    recMaterialized: '已生成 {count} 项任务',
    recCreated: '已创建定期规则（生成 {count} 项）',
    recUpdated: '已更新定期规则',
    recDeleted: '已删除定期规则',
    recArchiveFuture: '同时归档未开始的未来任务',
    recTargetTop: '临时任务',
    recEnabled: '启用',
    recEmpty: '暂无',
    saveBtn: '保存',
    cancelBtn: '取消',
    closeBtn: '关闭',
    taskCreated: '已添加任务',
    taskUpdated: '已更新任务',
    taskDeleted: '已删除任务',
    colorUpdated: '已更新负责人颜色',
    // Password Modal
    changePasswordTitle: '修改密码',
    currentPassword: '当前密码',
    newPassword: '新密码',
    confirmPassword: '确认新密码',
    passwordMismatch: '两次输入的新密码不一致',
    passwordTooShort: '密码长度至少为 4 个字符',
    passwordUpdated: '密码修改成功',
    // Report Modal
    reportTitle: '报告导出',
    reportFormatText: '文本 / Markdown',
    reportFormatWiki: 'Confluence Wiki',
    reportIncludeDone: '包含已完成',
    reportIncludeCustom: '包含自定义字段',
    reportFilteredOnly: '仅当前筛选',
    reportTempSection: '【临时任务】',
    reportCopyBtn: '复制',
    reportDownloadBtn: '下载',
    reportCopied: '已复制到剪贴板',
    // Admin Modal
    adminModalTitle: '管理设置',
    tabUsers: '用户',
    tabTaskTypes: '任务类型',
    tabHolidays: '节假日',
    tabTemplates: '模板',
    tabRecurring: '定期任务',
    tabNotifications: '通知',
    tabArchive: '归档',
    tabBackup: '备份与恢复',
    // Admin Users
    colUsername: '用户名',
    colDisplayName: '显示名称',
    colChatHandle: 'Mattermost',
    chatHandlePlaceholder: '@handle',
    colRole: '角色',
    colColor: '颜色',
    colResetPassword: '重置密码',
    colActions: '操作',
    resetPasswordPlaceholder: '新密码',
    userCreated: '已新增用户',
    userUpdated: '已更新用户',
    userDeleted: '已删除用户',
    confirmDeleteUser: '确定要删除用户「{name}」吗？',
    // Admin Task Types
    colNameJa: '日文名',
    colNameZh: '中文名',
    colSortOrder: '排序',
    typeCreated: '已新增任务类型',
    typeUpdated: '已更新任务类型',
    typeDeleted: '已删除任务类型',
    confirmDeleteType: '确定要删除任务类型「{name}」吗？',
    // Admin Holidays
    holidaysStatutory: '法定节假日',
    holidaysCompany: '公司假日',
    holidayNamePlaceholder: '名称',
    importCsvBtn: '导入 CSV',
    syncGoogleBtn: '同步 Google',
    rawJsonBtn: 'JSON',
    csvImported: '已导入 {count} 个节假日',
    googleSynced: '已同步 {count} 个法定节假日',
    holidaysSaved: '节假日配置已保存',
    // Admin Notifications
    notifEnabled: '启用',
    notifTestBtn: '测试发送',
    notifRunBtn: '立即检查',
    notifWebhookUrl: 'Webhook URL',
    notifScheduleTime: '每日时间',
    notifChannel: '频道',
    notifUsername: '发送者名',
    notifEventEndToday: '到期当日',
    notifEventBeforeEnd: '到期前 N 工作日',
    notifEventOverdue: '已逾期',
    notifEventStartToday: '开始当日',
    notifTemplate: '消息模板',
    notifPreview: '预览',
    notifLogs: '发送记录',
    notifNoLogs: '暂无',
    notifSaved: '通知配置已保存',
    notifTestSent: '测试通知已发送',
    notifRunDone: '已发送 {sent} / 失败 {failed} / 跳过 {skipped}',
    // Admin Archive
    archiveEmpty: '暂无',
    archiveUnarchiveBtn: '恢复',
    archivePurgeBtn: '彻底删除',
    confirmPurgeTask: '确定彻底删除「{name}」吗？',
    colArchivedAt: '归档时间',
    // Admin Backup
    downloadDbBtn: 'SQLite DB',
    downloadJsonBtn: 'JSON',
    runBackupNowBtn: '立即备份',
    backupRunSuccess: '已创建备份文件',
    rollingBackupsTitle: '自动备份',
    noBackups: '暂无',
    colFilename: '文件名',
    colBackupKind: '类型',
    colSize: '大小',
    colCreatedAt: '创建时间',
    downloadBtn: '下载',
    restoreTitle: '恢复',
    restoreDbBtn: '恢复 DB',
    restoreJsonBtn: '恢复 JSON',
    selectFileFirst: '请先选择要上传的备份文件',
    confirmRestoreDb: '确定使用所选 SQLite DB 文件覆盖当前所有数据吗？',
    confirmRestoreJson: '确定使用所选 JSON 文件覆盖当前所有数据和节假日配置吗？',
    restoreSuccess: '数据恢复成功，已重新加载最新看板。',
    // Confirm Modal
    confirmTitle: '确认操作',
    confirmOk: '确认',
    // Validation
    nameRequired: '请输入名称',
  },
};

const ERROR_MESSAGES = {
  ja: {
    AUTH_REQUIRED: 'ログインが必要です',
    INVALID_CREDENTIALS: 'ユーザー名またはパスワードが正しくありません',
    FORBIDDEN: 'この操作を行う権限がありません',
    TASK_OVERLAP: '同じ行・レーン内でタスク期間が重複しています',
    OUTSIDE_PARENT: '子タスクは親タスクの期間内に収まる必要があります',
    PARENT_IMMUTABLE: 'タスクの所属（親タスク・子タスク・臨時タスク）は変更できません',
    INVALID_DATE: '日付の形式が正しくありません（YYYY-MM-DD）',
    NON_WORKING_DAY: '開始日には営業日（土日・祝日以外）を指定してください',
    INVALID_DURATION: '工数は1以上の整数を指定してください',
    NOT_FOUND: '対象のデータが見つかりません',
    USER_EXISTS: 'このユーザー名は既に使用されています',
    CANNOT_DELETE_SELF: '現在ログイン中の自分自身は削除できません',
    LAST_ADMIN: '最後の管理者の権限変更や削除はできません',
    USER_HAS_TASKS: '担当タスクが残っているユーザーは削除できません',
    TYPE_IN_USE: 'タスクで使用中の種別は削除できません',
    INVALID_HOLIDAYS: '祝日データの形式が正しくありません（YYYY-MM-DD配列）',
    SNAPSHOT_NOT_FOUND_FOR_DATE: '指定日以前のスナップショットは見つかりませんでした',
    INVALID_BACKUP: 'バックアップファイルが不正または破損しています',
    INVALID_INPUT: '入力値が正しくありません',
    BOARD_CONFLICT: '他のセッションで更新されました。最新状態を再読み込みしました',
    INVALID_CRON: 'Cron式の形式が正しくありません（5フィールド）',
    HOLIDAY_SYNC_FAILED: 'Google祝日の同期に失敗しました',
    INVALID_CSV: 'CSVの形式が正しくありません',
    TEMPLATE_INVALID: 'テンプレートの構成が正しくありません（期間超過または重複）',
    INVALID_CUSTOM_FIELD: 'カスタム項目の形式が正しくありません（URL・日付形式を確認してください）',
    INVALID_NOTIFICATION_CONFIG: '通知設定が正しくありません（Webhook URLや時刻を確認してください）',
    NOTIFICATION_SEND_FAILED: '通知の送信に失敗しました',
    METHOD_NOT_ALLOWED: '許可されていない操作です（HTTP 405）',
    INTERNAL_ERROR: 'サーバー内部でエラーが発生しました',
    NETWORK_ERROR: 'サーバーと通信できませんでした',
    UNKNOWN_ERROR: 'エラーが発生しました',
  },
  zh: {
    AUTH_REQUIRED: '请先登录',
    INVALID_CREDENTIALS: '用户名或密码错误',
    FORBIDDEN: '您没有权限执行此操作',
    TASK_OVERLAP: '同一行或同一泳道内存在时间重叠的任务',
    OUTSIDE_PARENT: '子任务的时间范围必须完全在父任务范围内',
    PARENT_IMMUTABLE: '不可更改任务的层级归属（父任务/子任务/临时任务）',
    INVALID_DATE: '日期格式无效（应为 YYYY-MM-DD）',
    NON_WORKING_DAY: '开始日期必须是工作日（非周末且非节假日）',
    INVALID_DURATION: '工时必须为大于等于 1 的整数',
    NOT_FOUND: '未找到目标数据',
    USER_EXISTS: '该用户名已存在',
    CANNOT_DELETE_SELF: '不能删除当前正在登录的账号',
    LAST_ADMIN: '无法取消或删除最后一个管理员账号',
    USER_HAS_TASKS: '该用户仍有负责的任务，无法删除',
    TYPE_IN_USE: '该任务类型仍被任务引用，无法删除',
    INVALID_HOLIDAYS: '节假日格式无效（应为 YYYY-MM-DD 字符串数组）',
    SNAPSHOT_NOT_FOUND_FOR_DATE: '未找到该日期及之前的历史快照',
    INVALID_BACKUP: '备份文件格式无效或已损坏',
    INVALID_INPUT: '输入参数无效，请检查后重试',
    BOARD_CONFLICT: '看板已被其他会话更新，已自动刷新为最新状态',
    INVALID_CRON: 'Cron 表达式无效（需要 5 个字段）',
    HOLIDAY_SYNC_FAILED: '同步 Google 节假日失败',
    INVALID_CSV: 'CSV 格式无效',
    TEMPLATE_INVALID: '模板配置无效（子任务超出父工时或同泳道重叠）',
    INVALID_CUSTOM_FIELD: '自定义字段格式无效（请检查日期或 URL 格式）',
    INVALID_NOTIFICATION_CONFIG: '通知配置无效（请检查 Webhook URL 或时间）',
    NOTIFICATION_SEND_FAILED: '通知发送失败',
    METHOD_NOT_ALLOWED: '不允许的请求方法（HTTP 405）',
    INTERNAL_ERROR: '服务器内部错误，请稍后重试',
    NETWORK_ERROR: '无法连接到服务器',
    UNKNOWN_ERROR: '操作失败，请重试',
  },
};

let currentLang = 'ja';
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'ja' || saved === 'zh') {
    currentLang = saved;
  }
} catch {
  // ignore storage errors
}

export function getLang() {
  return currentLang;
}

export function setLang(lang) {
  if (lang !== 'ja' && lang !== 'zh') return;
  currentLang = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // ignore
  }
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ja';
}

export function t(key, params = null) {
  const dict = DICT[currentLang] || DICT.ja;
  let str = dict[key] ?? DICT.ja[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      str = str.replaceAll(`{${k}}`, String(v ?? ''));
    }
  }
  return str;
}

export function translateError(err) {
  const map = ERROR_MESSAGES[currentLang] || ERROR_MESSAGES.ja;
  if (!err) return map.UNKNOWN_ERROR;
  if (typeof err === 'string') {
    return map[err] || err;
  }
  const code = err.error_code;
  if (code && map[code]) {
    return map[code];
  }
  if (err.detail && typeof err.detail === 'string') {
    return err.detail;
  }
  return map.UNKNOWN_ERROR;
}

export function getWeekdays() {
  return WEEKDAYS[currentLang] || WEEKDAYS.ja;
}

export function formatMonthHeader(year, month) {
  if (currentLang === 'zh') {
    return `${year}年${month}月`;
  }
  return `${year}年${month}月`;
}

export function getTypeName(typeObj) {
  if (!typeObj) return '';
  return currentLang === 'zh' ? (typeObj.name_zh || typeObj.name_ja) : (typeObj.name_ja || typeObj.name_zh);
}

export function getStatusInfo(status) {
  switch (status) {
    case 'done':
      return { icon: '✓', label: t('statusDone'), key: 'done' };
    case 'in_progress':
      return { icon: '◐', label: t('statusInProgress'), key: 'in_progress' };
    case 'todo':
    default:
      return { icon: '○', label: t('statusTodo'), key: 'todo' };
  }
}

export function getKindLabel(kind, parentId) {
  if (kind === 'group') return t('kindGroup');
  if (parentId) return t('kindChild');
  return t('kindTemp');
}

export function formatDays(n) {
  return `${n}${t('daysUnit')}`;
}
