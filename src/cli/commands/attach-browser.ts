import { confirm, isCancel, select, text } from '@clack/prompts';
import { browserInstanceLabel, ChatPageAdapter, describeChatPageError } from '../../agent/chatpage/adapter';
import { paths } from '../../config/paths';
import { CHATPAGE_PROFILE_INSTANCE, normalizeProfileConfig } from '../../config/profile-schema';
import { loadRootConfig, readActiveProfile, saveRootConfig, withConfigFileLock } from '../../config/profile-store';

function validateAlias(name: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || name === 'default') {
    return '名称需为 1–32 位小写字母、数字或连字符，以字母或数字开头，且不能叫 default。';
  }
}

export async function runAttachBrowser(options: { profile?: string; keepOldAs?: string } = {}): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在本机交互式终端运行此命令。');
  const file = paths.configFile;
  const root = await loadRootConfig(file);
  const name = options.profile ?? await readActiveProfile(paths.rootDir) ?? root?.activeProfile;
  const profile = name && root && Object.hasOwn(root.profiles, name) ? root.profiles[name] : undefined;
  if (!name || !profile || profile.agentKind !== 'chatpage') throw new Error('请用 --profile 指定已有的 ChatPage 机器人配置。');

  const adapter = new ChatPageAdapter(profile.chatpage);
  const configured = adapter.browserProfiles();
  const defaultId = configured[0]?.instanceId;
  const discovered = await adapter.browserInstances().catch(error => { throw new Error(describeChatPageError(error)); });
  const candidates = discovered.filter(item => typeof item?.id === 'string' && CHATPAGE_PROFILE_INSTANCE.test(item.id)
    && item.online && !item.draining && !item.idConflict && !item.connectionError);
  if (!candidates.length) throw new Error('没有可用的浏览器 Profile。请先在目标浏览器开启网关。');
  const selected = await select({
    message: '选择浏览器 Profile。请核对目标浏览器设置里的「本浏览器标识」。',
    options: candidates.map(item => ({
      value: item.id,
      label: browserInstanceLabel(item.label) || '未命名 Profile',
      hint: item.id,
    })),
  });
  if (isCancel(selected)) return;
  const existing = configured.find(item => item.instanceId === selected);
  if (existing) {
    console.log(`此实例已绑定为 ${existing.name}。飞书中可发送 /profile ${existing.name}。`);
    return;
  }
  const targetLabel = browserInstanceLabel(candidates.find(item => item.id === selected)?.label) || '未命名 Profile';
  const suggestion = targetLabel.toLowerCase();
  const alias = defaultId ? await text({
    message: '飞书切换命令使用的名称',
    defaultValue: validateAlias(suggestion) ? undefined : suggestion,
    placeholder: validateAlias(suggestion) ? '例如 ego-work' : suggestion,
    validate: value => value ? validateAlias(value) : validateAlias(suggestion),
  }) : 'default';
  if (isCancel(alias)) return;

  const { keepOldAs } = options;
  const named = profile.chatpage?.browserProfiles ?? {};
  const previous = Object.hasOwn(named, alias) ? named[alias] : undefined;
  if (previous && !keepOldAs) throw new Error(`名称 ${alias} 已绑定。要更换目标，请用 --keep-old-as <原目标的新名称> 保留旧会话的目标。`);
  if (keepOldAs && (!previous || validateAlias(keepOldAs) || Object.hasOwn(named, keepOldAs))) {
    throw new Error('--keep-old-as 仅用于替换已有绑定，请指定一个可用的新名称。');
  }

  await adapter.checkBrowserDelegation(selected);
  const keep = previous && keepOldAs ? ` 原实例 ${previous.browserInstanceId} 将保留为 ${keepOldAs}。` : '';
  const approved = await confirm({
    message: `将 /profile ${alias} 绑定到 ${targetLabel}（${selected}）？${keep}`,
    initialValue: false,
  });
  if (isCancel(approved) || !approved) return;

  await withConfigFileLock(file, async () => {
    const current = await loadRootConfig(file);
    const currentProfile = current && Object.hasOwn(current.profiles, name) ? current.profiles[name] : undefined;
    if (!current || currentProfile?.agentKind !== 'chatpage' || JSON.stringify(currentProfile.chatpage) !== JSON.stringify(profile.chatpage)) {
      throw new Error('机器人配置在选择期间已更新，请重新运行接入命令。');
    }
    current.profiles[name] = normalizeProfileConfig({
      ...currentProfile,
      chatpage: {
        ...currentProfile.chatpage,
        browserInstanceId: defaultId ?? selected,
        ...(defaultId ? { browserProfiles: {
          ...named,
          ...(previous && keepOldAs ? { [keepOldAs]: previous } : {}),
          [alias]: { browserInstanceId: selected },
        } } : {}),
      },
    });
    await saveRootConfig(current, file);
  });
  console.log(`已绑定 ${alias} → ${targetLabel}（${selected}）。`);
  console.log(`运行 lark-channel-bridge restart --profile ${name}，然后在飞书发送 /profile ${alias}。`);
}
