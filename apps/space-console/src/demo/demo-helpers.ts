import type { LocaleId } from '../i18n';

export const HI0_LANDING_PAGE_URL = 'https://hi0.app';

export interface DemoCopy {
  close: string;
  unsupported: {
    title: string;
    defaultBody: string;
    storeInstallBody: string;
  };
  promo: {
    cta: string;
  };
}

export function getDemoCopy(locale: LocaleId): DemoCopy {
  if (locale === 'zh-Hans') {
    return {
      close: '知道了',
      unsupported: {
        title: '在线试用 Demo 暂不支持',
        defaultBody: '该功能在临时在线 Demo 中不可用，建议前往官网下载本地版体验完整能力。',
        storeInstallBody: '在线试用 Demo 暂不支持安装大型本地软件或扩展包，建议前往官网下载本地版。',
      },
      promo: {
        cta: '前往官网下载',
      },
    };
  }

  return {
    close: 'Close',
    unsupported: {
      title: 'Not Supported in Online Demo',
      defaultBody: 'This action is unavailable in the temporary online demo. Visit hi0.app to download the full local runtime.',
      storeInstallBody: 'Installing heavy native desktop apps or packs is disabled in the online demo. Visit hi0.app to unlock.',
    },
    promo: {
      cta: 'Get Hi0 on hi0.app',
    },
  };
}
