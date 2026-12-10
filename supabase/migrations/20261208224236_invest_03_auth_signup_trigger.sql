-- Only signups made with options.data.app = 'raineinvest' get an invest.users row.
CREATE TRIGGER invest_on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION invest.handle_new_user();
