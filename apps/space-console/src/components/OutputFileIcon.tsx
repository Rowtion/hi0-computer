import {
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Globe,
  ScrollText,
} from 'lucide-react';
import { classifyWorkspaceFile, isLogFile, isMediaFile } from '../lib/file-types';

export function OutputFileIcon({
  name,
  isDirectory = false,
  size = 14,
}: {
  name: string;
  isDirectory?: boolean;
  size?: number;
}) {
  if (isDirectory) return <FolderOpen size={size} aria-hidden="true" />;
  const cls = classifyWorkspaceFile(name);
  if (cls.deliverableKind === 'image') return <FileImage size={size} aria-hidden="true" />;
  if (cls.deliverableKind === 'web') return <Globe size={size} aria-hidden="true" />;
  if (cls.deliverableKind === 'data') return <FileSpreadsheet size={size} aria-hidden="true" />;
  if (cls.deliverableKind === 'code') return <FileCode2 size={size} aria-hidden="true" />;
  if (isMediaFile(name)) return <Film size={size} aria-hidden="true" />;
  if (isLogFile(name)) return <ScrollText size={size} aria-hidden="true" />;
  if (cls.kind === 'archive') return <FileArchive size={size} aria-hidden="true" />;
  return <FileText size={size} aria-hidden="true" />;
}
