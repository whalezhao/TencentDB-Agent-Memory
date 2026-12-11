/**
 * ReleaseNotesDialog — 版本公告弹窗（从顶栏「更新公告」触发）。
 *
 * 数据来自 @/constants/releases 的静态数组，随前端构建发布；
 * 这里只负责按当前语言渲染，不发起网络请求。
 */
import { useTranslation } from 'react-i18next';
import { Modal, Tag, Text } from 'tea-component';
import { RELEASE_NOTES, localized } from '@/constants/releases';
import './release-notes.css';

export function ReleaseNotesDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();

  return (
    <Modal visible caption={t('releases.caption')} size="m" onClose={onClose}>
      <Modal.Body>
        <div className="_release-notes-list">
          {RELEASE_NOTES.map((note) => (
            <section key={note.id} className="_release-note" data-testid="release-note">
              <header className="_release-note-head">
                <Text style={{ fontSize: 14, fontWeight: 600 }}>
                  {localized(note.title, i18n.language)}
                </Text>
                <Tag variant="soft" size="sm">v{note.version}</Tag>
                <Text theme="weak" style={{ marginLeft: 'auto', fontSize: 12 }}>
                  {note.date}
                </Text>
              </header>
              <ul className="_release-note-items">
                {note.items.map((item, index) => (
                  <li key={index}>{localized(item, i18n.language)}</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </Modal.Body>
    </Modal>
  );
}