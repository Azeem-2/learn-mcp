-- Refresh tokens keep a connection alive. Disconnecting an app, or changing the password, must end them.
CREATE TRIGGER "end_connection" AFTER DELETE ON "oauthConsent" BEGIN
  DELETE FROM "oauthRefreshToken" WHERE clientId = OLD.clientId AND userId = OLD.userId AND referenceId IS OLD.referenceId;
END;
CREATE TRIGGER "end_connections_on_new_password" AFTER UPDATE OF password ON "account" WHEN OLD.password IS NOT NEW.password BEGIN
  DELETE FROM "oauthRefreshToken" WHERE userId = NEW.userId;
END;
