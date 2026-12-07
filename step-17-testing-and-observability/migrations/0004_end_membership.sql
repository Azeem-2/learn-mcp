-- Leaving a company ends the person's connections to it, and any spare invitation that would let them back in.
CREATE TRIGGER "end_membership" AFTER DELETE ON "member" BEGIN
  DELETE FROM "oauthRefreshToken" WHERE userId = OLD.userId AND referenceId = OLD.organizationId;
  DELETE FROM "invitation" WHERE organizationId = OLD.organizationId AND email = (SELECT email FROM "user" WHERE id = OLD.userId);
END;
