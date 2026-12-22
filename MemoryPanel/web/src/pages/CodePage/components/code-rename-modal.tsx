/**
 * CodeRenameModal —— 修改 CodeGraph 显示名称。
 *
 * 仅修改展示名（repo_name），不改仓库地址 / 分支 / 索引；提交前在前端做
 * 与服务端一致的校验（去空白、非空、长度上限、控制字符）。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Form, Input, Modal } from 'tea-component';
import { CODE_GRAPH_NAME_MAX_LENGTH, validateCodeGraphName } from '../constants/code-constants';

export function CodeRenameModal({
  initialName,
  saving,
  onClose,
  onSubmit,
}: {
  initialName: string;
  saving: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const validation = validateCodeGraphName(name);
  const errorMessage = !validation.ok
    ? {
        empty: t('code.rename.error.empty'),
        tooLong: t('code.rename.error.tooLong', { max: CODE_GRAPH_NAME_MAX_LENGTH }),
        invalid: t('code.rename.error.invalid'),
      }[validation.reason]
    : null;

  const submit = async () => {
    if (!validation.ok || saving) return;
    await onSubmit(validation.name);
  };

  return (
    <Modal
      visible
      caption={t('code.rename.caption')}
      size="s"
      onClose={onClose}
      disableEscape={saving}
    >
      <Modal.Body>
        <Form>
          <Form.Item
            label={t('code.rename.name')}
            required
            extra={t('code.rename.nameExtra')}
          >
            <Input
              size="full"
              value={name}
              onChange={(v) => setName(String(v ?? ''))}
              placeholder={t('code.rename.namePlaceholder')}
            />
          </Form.Item>
          {errorMessage && (
            <Form.Item>
              <Alert type="error">{errorMessage}</Alert>
            </Form.Item>
          )}
        </Form>
      </Modal.Body>
      <Modal.Footer>
        <Button
          type="primary"
          onClick={() => void submit()}
          disabled={!validation.ok}
          loading={saving}
        >
          {t('common.save')}
        </Button>
        <Button onClick={onClose} disabled={saving}>
          {t('common.cancel')}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}