'use client';

import {useEffect, useRef} from 'react';
import type {User} from 'firebase/auth';
import {bindAdminWorkspace} from '../../scripts/hpma-frame-transport.js';

export default function HpmaWorkspace({user, ownerSignal, currentUser}: {
  user: User; ownerSignal: AbortSignal; currentUser: () => User|null;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!frame.current) return;
    const {uid, email} = user;
    return bindAdminWorkspace(frame.current, () => user.getIdToken(), window, ownerSignal, () => {
      const current = currentUser();
      return current === user && current.uid === uid && current.email === email && current.emailVerified;
    });
  }, [user, ownerSignal, currentUser]);
  return <iframe ref={frame} title="HPMA project board and context graph" referrerPolicy="no-referrer"
    style={{display:'block',width:'100%',height:'calc(100dvh - 64px)',minHeight:'24rem',border:0}}/>;
}
