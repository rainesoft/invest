import { ThemeProvider } from '@components/ThemeProvider';
import VaultNavbar from '@components/VaultNavbar';
import { supabaseServer } from '@lib/supabase-server';
import { redirect } from 'next/navigation';
import { isAdminSession } from '@lib/require-admin';

export default async function VaultLayout({ children }: { children: React.ReactNode }) {
  const supabase = await supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  
  if (!user) {
    redirect('/login');
  }

  // Enforce Onboarding
  const { data: riskSettings } = await supabase
    .from('user_risk_settings')
    .select('telegram_chat_id')
    .eq('user_id', user.id)
    .single();

  if (!riskSettings || !riskSettings.telegram_chat_id) {
    redirect('/onboarding');
  }

  // Same check as the admin pages and API: invest.users.is_admin.
  const isAdmin = await isAdminSession();

  return (
    <ThemeProvider>
      <div className="vault-layout">
        {/* Floating Header */}
        <VaultNavbar isAdmin={isAdmin} />

        <main className="vault-main" style={{ flex: 1, zIndex: 10, display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: '100%', maxWidth: '1200px' }}>
            {children}
          </div>
        </main>
      </div>
    </ThemeProvider>
  );
}
