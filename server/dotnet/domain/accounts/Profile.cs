namespace MyScoutee;

public static class Profile
{
    static View Counts(Doc source, string names) => names.Split(' ').ToDictionary(k => k, k => (object?)source.CountOf(k));
    public static View Menu(Doc user)
    {
        var a = user.Object("activities");
        var chat = a.Object("chat");
        var result = Counts(a, "chats notifications");
        var counters = Counts(chat, "all appSupport contacts");
        counters["supportCases"] = Counts(chat.Object("supportCases"), "pending warned picked solved blocked all");
        result["chat"] = counters;
        return result;
    }
    public static string StatusOf(Doc user)
    {
        var status = user.Text("profileStatus");
        if (status is not ("blocked" or "onboarding")) status = user.Text("status") switch
        {
            "D" => "deleted",
            "B" => "blocked",
            "I" => "inactive",
            "F" => "friends only",
            "H" => "host only",
            "A" => "public",
            _ => status == "" ? "public" : status
        };
        return status;
    }
    public static View Project(Doc user)
    {
        var status = StatusOf(user);
        var output = user.Strings("name city initials gender partitionKey previousProfileStatus deletedAtIso headline about");
        output["id"] = user.Text("userId");
        output["admin"] = user.Flag("admin");
        output["operator"] = user.Flag("operator");
        output["completion"] = user.CountOf("completion");
        output["profileStatus"] = status;
        output["interfaceMode"] = user.Text("interfaceMode") == "advanced" ? "advanced" : "lite";
        var coords = user.Object("locationCoordinates");
        output["locationCoordinates"] = coords.ElementCount > 0 ? new { latitude = coords.Value("latitude"), longitude = coords.Value("longitude") } : null;
        output["images"] = user.List("images").OfType<BsonString>().Select(v => v.Value.Trim()).Where(v => v != "").ToArray();
        output["notificationPreferences"] = new { muted = user.Object("notificationPreferences").Flag("muted") };
        output["counterOverrides"] = output["activities"] = Menu(user);
        return output;
    }
}
