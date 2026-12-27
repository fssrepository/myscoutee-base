import React, { useState } from 'react';
import { Icon } from '@fssrepository/myscoutee-components';
import { AppUtils } from '@shared/core/base/app-utils';

export function Avatar({ avatar, src = avatar?.imageUrl, className = 'avatar' }) {
  const [failed, setFailed] = useState('');
  if (!avatar) return null;
  const initials = avatar.initials || AppUtils.initialsFromText(avatar.name || '');
  if (src && src !== failed) return <img className={className} src={src} alt={initials} loading="lazy"
    decoding="async" onError={() => setFailed(src)}/>;
  return <span className={className}>
    {avatar.gender === 'system' ? <Icon name="auto_awesome"/> : initials}
  </span>;
}
