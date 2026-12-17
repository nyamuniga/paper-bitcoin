import { useLocation, useNavigate } from 'react-router-dom';
import { SendToScreen } from '../features/send/SendToScreen';
import { useWalletStore } from '../store/wallet';

interface SendRouteState {
  mintUrl?: string | null;
}

export function SendPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state ?? null) as SendRouteState | null;
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const mints = Object.keys(mintBalances);
  const preferred = state?.mintUrl || localStorage.getItem('preferred_mint_url');
  const mintUrl = preferred && mints.includes(preferred) ? preferred : mints[0] || null;

  return (
    <SendToScreen
      mintUrl={mintUrl}
      onBack={() => (window.history.state?.idx > 0 ? navigate(-1) : navigate('/'))}
    />
  );
}
