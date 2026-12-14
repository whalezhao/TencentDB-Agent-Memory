/**
 * AdminApiKeyPanel — 管理员专用「全部 API Key」。
 *
 * 与自助页（ApiKeysPage）的区别：
 *   - 跨用户：不带 user_id 调 user-key/list，由内核返回全部用户的 key；
 *   - 含已吊销：include_revoked=true，软删除后的行以「已吊销」状态保留；
 *   - 可代建：创建时指定 user_id，明文仍只在创建响应里出现一次。
 *
 * 安全边界（内核保证）：list 只回 key_prefix，任何列表接口都不下发明文 key；
 * 本页也只在创建成功的那一次展示明文，关闭提示后无法再次查看。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Moment } from 'moment';
import moment from 'moment';
import {
  Alert,
  Button,
  Card,
  Copy,
  DatePicker,
  Form,
  H3,
  Input,
  Justify,
  Modal,
  Select,
  Table,
  Text,
} from 'tea-component';
import { AddIcon } from 'tea-icons-react';
import { userKeysApi, usersApi, type UserKey, type PublicUser } from '@/lib/teamApi';
import { StatusTag, type StatusTheme } from '@/components/StatusTag';
import { useCurrentRole } from '@/services/useCurrentRole';
import { tea } from '@/lib/tea-bridge';
import '../../ApiKeysPage/styles/api-key-panel.css';

const { autotip } = Table.addons;

type EffectiveStatus = 'active' | 'revoked' | 'expired';
type StatusFilter = 'all' | EffectiveStatus;

function effectiveStatus(key: UserKey): EffectiveStatus {
  if (key.status === 'revoked' || key.revoked_at) return 'revoked';
  if (key.expires_at && new Date(key.expires_at).getTime() <= Date.now()) return 'expired';
  return 'active';
}

const STATUS_THEME: Record<EffectiveStatus, StatusTheme> = {
  active: 'success',
  revoked: 'error',
  expired: 'warning',
};

function formatTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function AdminApiKeyPanel() {
  const { t } = useTranslation();
  const role = useCurrentRole();
  const isAdmin = role === 'admin';

  const [keys, setKeys] = useState<UserKey[]>([]);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const refresh = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    try {
      const list = await userKeysApi.adminList({
        user_id: userId || undefined,
        include_revoked: true,
      });
      list.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
      setKeys(list);
    } catch (e) {
      tea.notify.error(e);
      setKeys([]);
    } finally {
      setLoading(false);
    }
  }, [isAdmin, userId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    void usersApi
      .list()
      .then((list) => {
        if (!cancelled) setUsers(list);
      })
      .catch(() => {
        if (!cancelled) setUsers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const usernameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of users) map.set(u.user_id, u.username);
    return map;
  }, [users]);

  // 状态筛选在前端做：内核 list 没有 status 参数，include_revoked 已把 revoked 行带回来。
  const visibleKeys = useMemo(
    () => keys.filter((k) => statusFilter === 'all' || effectiveStatus(k) === statusFilter),
    [keys, statusFilter],
  );

  // ---- 代建弹窗 ----
  const [showCreate, setShowCreate] = useState(false);
  const [createUserId, setCreateUserId] = useState('');
  const [newExpiresAt, setNewExpiresAt] = useState<Moment | null>(null);
  const [creating, setCreating] = useState(false);
  const [freshKey, setFreshKey] = useState<{ keyId: string; secret: string } | null>(null);

  async function handleCreate() {
    if (!createUserId) return;
    setCreating(true);
    try {
      const key = await userKeysApi.create({
        user_id: createUserId,
        expires_at: newExpiresAt ? newExpiresAt.endOf('day').toISOString() : undefined,
      });
      setNewExpiresAt(null);
      setCreateUserId('');
      setShowCreate(false);
      if (key.key_value) setFreshKey({ keyId: key.key_id, secret: key.key_value });
      await refresh();
    } catch (e) {
      tea.notify.error(e);
    } finally {
      setCreating(false);
    }
  }

  // ---- 编辑弹窗（名称 / 过期时间）----
  const [editing, setEditing] = useState<UserKey | null>(null);
  const [editName, setEditName] = useState('');
  const [editExpiresAt, setEditExpiresAt] = useState<Moment | null>(null);
  const [saving, setSaving] = useState(false);

  function openEdit(key: UserKey) {
    setEditing(key);
    setEditName(key.name ?? '');
    setEditExpiresAt(key.expires_at ? moment(key.expires_at) : null);
  }

  async function handleSaveEdit() {
    if (!editing) return;
    const patch: { name?: string; expires_at?: string | null } = {};

    // 后端要求 name 至少 1 字符且不能置空：留空/未改动的名称不提交。
    const name = editName.trim();
    if (name && name !== (editing.name ?? '')) patch.name = name;

    // 过期时间按「日」比较，避免打开后直接保存把已有时间规范化成当天 23:59:59。
    const currentExpiry = editing.expires_at ? moment(editing.expires_at).format('YYYY-MM-DD') : null;
    const nextExpiry = editExpiresAt ? editExpiresAt.format('YYYY-MM-DD') : null;
    if (nextExpiry !== currentExpiry) {
      patch.expires_at = editExpiresAt ? editExpiresAt.endOf('day').toISOString() : null;
    }

    if (Object.keys(patch).length === 0) {
      setEditing(null);
      return;
    }

    setSaving(true);
    try {
      await userKeysApi.update({ key_id: editing.key_id, ...patch });
      tea.notify.success(t('adminApiKey.edit.saved'));
      setEditing(null);
      await refresh();
    } catch (e) {
      tea.notify.error(e);
    } finally {
      setSaving(false);
    }
  }

  async function handleRevoke(key: UserKey) {
    const ok = await tea.confirm({
      message: t('adminApiKey.confirm.revoke', { name: key.key_prefix || key.key_id }),
      description: t('adminApiKey.confirm.revoke.desc'),
      okText: t('adminApiKey.confirm.revoke.ok'),
    });
    if (!ok) return;
    try {
      await userKeysApi.revoke(key.key_id);
      await refresh();
    } catch (e) {
      tea.notify.error(e);
    }
  }

  if (!isAdmin) {
    return (
      <div className="_memory-apikey-body">
        <Alert type="warning">{t('adminApiKey.denied')}</Alert>
      </div>
    );
  }

  const statusLabel = (s: EffectiveStatus) => t(`adminApiKey.status.${s}`);

  return (
    <div className="_memory-apikey-body">
      {freshKey && (
        <Alert type="success" onClose={() => setFreshKey(null)}>
          <div className="_memory-apikey-fresh">
            <p className="_memory-apikey-fresh-desc">
              {t('adminApiKey.fresh.desc', { keyId: freshKey.keyId })}
            </p>
            <div className="_memory-apikey-fresh-code-row">
              <code className="_memory-apikey-fresh-code">{freshKey.secret}</code>
              <Copy text={freshKey.secret} onCopy={() => setFreshKey(null)} />
            </div>
          </div>
        </Alert>
      )}

      <Justify
        left={
          <div>
            <H3>{t('adminApiKey.title')}</H3>
            <Text theme="text" parent="div" style={{ marginTop: 4 }}>
              {t('adminApiKey.desc')}
            </Text>
          </div>
        }
        right={
          <Button
            type="primary"
            onClick={() => {
              setShowCreate(true);
              setCreateUserId('');
              setNewExpiresAt(null);
            }}
          >
            <AddIcon size={14} />
            {t('adminApiKey.create')}
          </Button>
        }
      />

      <Card>
        <div style={{ display: 'flex', gap: 12, padding: '12px 16px', flexWrap: 'wrap' }}>
          <Select
            value={userId}
            onChange={setUserId}
            placeholder={t('adminApiKey.filter.user.all')}
            options={[
              { value: '', text: t('adminApiKey.filter.user.all') },
              ...users.map((u) => ({ value: u.user_id, text: u.username || u.user_id })),
            ]}
          />
          <Select
            value={statusFilter}
            onChange={(v) => setStatusFilter(v as StatusFilter)}
            options={[
              { value: 'all', text: t('adminApiKey.filter.status.all') },
              { value: 'active', text: t('adminApiKey.status.active') },
              { value: 'revoked', text: t('adminApiKey.status.revoked') },
              { value: 'expired', text: t('adminApiKey.status.expired') },
            ]}
          />
        </div>
        <Table
          verticalTop
          records={visibleKeys}
          recordKey="key_id"
          columns={[
            {
              key: 'user',
              header: t('adminApiKey.table.user'),
              render: (key) => (
                <div>
                  <Text parent="div">
                    {key.username || usernameById.get(key.user_id ?? '') || '—'}
                  </Text>
                  <Text theme="weak" parent="div" style={{ fontSize: 11 }}>
                    {key.user_id || '—'}
                  </Text>
                </div>
              ),
            },
            {
              key: 'key_prefix',
              header: t('adminApiKey.table.keyPrefix'),
              render: (key) => (
                <Text parent="code" style={{ fontSize: 12 }}>
                  {key.key_prefix || '—'}
                </Text>
              ),
            },
            {
              key: 'status',
              header: t('adminApiKey.table.status'),
              width: 110,
              render: (key) => {
                const s = effectiveStatus(key);
                return <StatusTag label={statusLabel(s)} theme={STATUS_THEME[s]} />;
              },
            },
            {
              key: 'created_at',
              header: t('adminApiKey.table.createdAt'),
              width: 160,
              render: (key) => <Text theme="text">{formatTime(key.created_at)}</Text>,
            },
            {
              key: 'expires_at',
              header: t('adminApiKey.table.expiresAt'),
              width: 160,
              render: (key) =>
                key.expires_at ? (
                  <Text theme="text">{formatTime(key.expires_at)}</Text>
                ) : (
                  <Text theme="weak">{t('adminApiKey.neverExpire')}</Text>
                ),
            },
            {
              key: 'last_used_at',
              header: t('adminApiKey.table.lastUsedAt'),
              width: 160,
              render: (key) =>
                key.last_used_at ? (
                  <Text theme="text">{formatTime(key.last_used_at)}</Text>
                ) : (
                  <Text theme="weak">{t('adminApiKey.neverUsed')}</Text>
                ),
            },
            {
              key: 'actions',
              header: t('adminApiKey.table.actions'),
              width: 140,
              align: 'right',
              render: (key) => {
                const revoked = effectiveStatus(key) === 'revoked';
                return (
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <Button type="text" disabled={revoked} onClick={() => openEdit(key)}>
                      {t('adminApiKey.edit')}
                    </Button>
                    <Button
                      type="text"
                      disabled={revoked}
                      onClick={() => void handleRevoke(key)}
                    >
                      {t('adminApiKey.revoke')}
                    </Button>
                  </div>
                );
              },
            },
          ]}
          addons={[
            autotip({
              isLoading: loading,
              emptyText: (
                <div className="_memory-apikey-empty">
                  <div className="_memory-apikey-empty-title">
                    {t('adminApiKey.empty.title')}
                  </div>
                  <div className="_memory-apikey-empty-desc">
                    {t('adminApiKey.empty.desc')}
                  </div>
                </div>
              ),
              onRetry: () => void refresh(),
            }),
          ]}
        />
      </Card>

      {showCreate && (
        <Modal
          visible
          caption={t('adminApiKey.create.caption')}
          size="s"
          onClose={() => setShowCreate(false)}
          disableEscape={creating}
        >
          <Modal.Body>
            <Form>
              <Form.Item label={t('adminApiKey.create.user')} required>
                <Select
                  size="full"
                  value={createUserId}
                  onChange={setCreateUserId}
                  placeholder={t('adminApiKey.create.user.placeholder')}
                  options={users.map((u) => ({ value: u.user_id, text: u.username || u.user_id }))}
                />
              </Form.Item>
              <Form.Item
                label={t('adminApiKey.create.expiresAt')}
                extra={t('adminApiKey.create.expiresAt.extra')}
              >
                <DatePicker
                  value={newExpiresAt ?? undefined}
                  onChange={(v) => setNewExpiresAt(v)}
                  disabledDate={(d) => !d.isBefore(moment().startOf('day'))}
                  placeholder={t('adminApiKey.create.expiresAt.placeholder')}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button
              type="primary"
              onClick={() => void handleCreate()}
              disabled={!createUserId || creating}
              loading={creating}
            >
              {t('adminApiKey.create.submit')}
            </Button>
            <Button onClick={() => setShowCreate(false)} disabled={creating}>
              {t('adminApiKey.create.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}

      {editing && (
        <Modal
          visible
          caption={t('adminApiKey.edit.caption')}
          size="s"
          onClose={() => setEditing(null)}
          disableEscape={saving}
        >
          <Modal.Body>
            <Form>
              <Form.Item
                label={t('adminApiKey.edit.name')}
                extra={t('adminApiKey.edit.name.extra')}
              >
                <Input
                  size="full"
                  value={editName}
                  onChange={setEditName}
                  maxLength={128}
                  placeholder={t('adminApiKey.edit.name.placeholder')}
                />
              </Form.Item>
              <Form.Item
                label={t('adminApiKey.edit.expiresAt')}
                extra={t('adminApiKey.edit.expiresAt.extra')}
              >
                <DatePicker
                  clearable
                  value={editExpiresAt ?? undefined}
                  onChange={(v) => setEditExpiresAt(v)}
                  placeholder={t('adminApiKey.edit.expiresAt.placeholder')}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" onClick={() => void handleSaveEdit()} loading={saving}>
              {t('adminApiKey.edit.submit')}
            </Button>
            <Button onClick={() => setEditing(null)} disabled={saving}>
              {t('adminApiKey.edit.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}
    </div>
  );
}
